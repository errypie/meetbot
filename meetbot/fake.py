"""Тестовый календарь без Exchange: правдоподобные встречи, приглашения, коллеги и переговорные.

Контракт словарей тот же, что у ExchangeCalendar. Данные строятся от текущей недели, так что интерфейс
всегда показывает «живую» картину. Новые приглашения приходят по одному за опрос, пока не кончатся.
"""
from __future__ import annotations

import base64
import hashlib
import random
import struct
import threading
import zlib
from datetime import date, datetime, time, timedelta, timezone
from typing import Dict, List, Optional, Sequence

from . import links
from .exchange import CalendarError, NotFound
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
# Как бывает в Exchange: у части адресатов во встрече вместо ФИО приходит логин
LOGINS = {"morozov.pa@sigma.example.ru": "MorozovPA", "smirnov.da@sigma.example.ru": "SBRF\\SmirnovDA"}
# Чьи календари мне открыты целиком (с темами и составом встреч); у остальных — только занятость
FULL_ACCESS = {"petrova.av@sigma.example.ru", "sidorov.mk@sigma.example.ru"}
ROOMS = [
    ("Москва, Кутузовский 32", [("room-k32-301@sigma.example.ru", "К32 · 301 · 8 мест"),
                                ("room-k32-512@sigma.example.ru", "К32 · 512 · 16 мест")]),
    ("Москва, Вавилова 19", [("room-v19-105@sigma.example.ru", "В19 · 105 · 6 мест"),
                             ("room-v19-ag@sigma.example.ru", "В19 · Актовый зал · 120 мест")]),
]
# (день недели, начало, минут, тема, место, организатор, участники, свободно/занято, категории)
WEEKLY = [
    (None, "10:00", 15, "Daily stand-up команды платежей", "https://jazz.sberbank.ru/sber-pay-daily?psw=OkJ3", ME, [0, 1, 2, 3], "Busy", ["Команда"]),
    (0, "11:00", 60, "Планирование спринта", "К32 · 512", "petrova.av@sigma.example.ru", [0, 1, 2, 3, 5], "Busy",
     ["Спринт"]),
    (1, "15:00", 30, "1:1 с руководителем", "Jazz", "morozov.pa@sigma.example.ru", [5], "Busy", []),
    (2, "13:00", 60, "Обед", "", ME, [], "Free", []),
    (2, "16:00", 90, "Приёмка релиза 24.12 (ПСИ)", "К32 · 512 / JAZZ", "sidorov.mk@sigma.example.ru", [1, 2, 4], "Busy",
     ["Релиз"]),
    (3, "12:00", 60, "Архитектурный комитет", "В19 · 105", "smirnov.da@sigma.example.ru", [3, 4], "Tentative", []),
    (4, "17:00", 45, "Ретроспектива спринта", "JAZZ https://jazz.sberbank.ru/sber-retro-7f2", "petrova.av@sigma.example.ru", [0, 1, 2, 3], "Busy",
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
# Большая встреча: длинный список участников с разными ответами, как у квартальных встреч в Outlook
CROWD_FIRST = ["Алексей", "Мария", "Ольга", "Сергей", "Дарья", "Никита", "Ирина", "Павел", "Юлия", "Артём"]
CROWD_LAST = ["Орлов", "Белова", "Зайцев", "Крылова", "Соколов", "Лебедева", "Новиков", "Фёдорова"]
CROWD = [("{}.{}@sigma.example.ru".format(["ao", "mb", "oz", "sk", "ds", "nl", "in", "pf", "yu", "ag"][i % 10], i),
          "{} {}".format(CROWD_LAST[i % len(CROWD_LAST)], CROWD_FIRST[i % len(CROWD_FIRST)])) for i in range(38)]
TITLES = {
    "petrova.av@sigma.example.ru": ("Руководитель команды", "Платежи"),
    "sidorov.mk@sigma.example.ru": ("Ведущий разработчик", "Платежи"),
    "kuznetsova.eo@sigma.example.ru": ("Продакт-менеджер", "Переводы"),
    "smirnov.da@sigma.example.ru": ("Архитектор", "Архитектура"),
    "volkova.ns@omega.example.ru": ("Аналитик", "Омега · Интеграции"),
    "morozov.pa@sigma.example.ru": ("Директор направления", "Платежи"),
}
CROWD_EMAILS = {e for e, _ in CROWD}
PHOTOS = {"petrova.av@sigma.example.ru": (0xe8, 0x8f, 0x6b), "volkova.ns@omega.example.ru": (0x6b, 0x9b, 0xe8),
          "smirnov.da@sigma.example.ru": (0x5f, 0xb8, 0x8a), ME: (0xb0, 0x8c, 0xe0)}
EXTRA_INVITES = [
    (5, "14:00", 60, "Оценка сторей к релизу 15.01", "petrova.av@sigma.example.ru", [0, 1, 2],
     "Оценим PAY-1201..PAY-1215. Список сторей в Jira, фильтр «Релиз 15.01»."),
    (2, "10:00", 45, "Встреча по бюджету 2027", "morozov.pa@sigma.example.ru", [5],
     "Нужны цифры по команде."),
]


def _people_count(e: dict) -> int:
    """Как у Exchange: участники и организатор, кроме меня; у встречи без участников — ноль."""
    if not e.get("is_meeting"):
        return 0
    people = {p.lower() for p in e.get("_people", ()) or ()}
    if e.get("my_response") != "Organizer":
        people.add((e.get("organizer") or "").lower())
    people -= {"", ME}
    return len(people)


def _seed(*parts) -> int:
    return int(hashlib.sha256("|".join(map(str, parts)).encode()).hexdigest()[:8], 16)


class FakeCalendar:
    def __init__(self, now: Optional[datetime] = None):
        self._lock = threading.Lock()
        self._now = now
        self._extra = list(EXTRA_INVITES)
        self._arrived: List[dict] = []
        self._polls = 0
        self._answers: Dict[str, str] = {}   # calendar_id -> мой ответ
        self._created: List[dict] = []       # встречи, созданные через create_meeting
        self._edited: Dict[str, dict] = {}   # event_id -> изменённые поля
        self._deleted: set = set()           # удалённые / отменённые id (или префиксы серии)
        self._shared: Dict[str, dict] = {}   # встречи из открытых мне календарей коллег, по id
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
            edited = dict(self._edited)
            deleted = set(self._deleted)
        for inv in self._invite_list():
            answer = answers.get(inv["calendar_id"], "NoResponseReceived")
            if inv["kind"] == "request" and answer != "Decline":
                out.append({"id": inv["calendar_id"], "subject": inv["subject"], "start": inv["start"],
                            "end": inv["end"], "all_day": False, "location": inv["location"],
                            "organizer": inv["organizer"], "organizer_name": inv["organizer_name"],
                            "my_response": answer, "free_busy": "Busy" if answer == "Accept" else "Tentative",
                            "cancelled": False, "is_meeting": True, "type": "Single", "recurring": False,
                            "categories": inv.get("categories") or [], "private": False, "reminder": 15,
                            "_people": [p["email"] for p in inv["required"] + inv["optional"]]})
        out.extend(dict(e) for e in created)
        res = []
        for e in out:
            eid = e["id"]
            series_key = "series:" + eid.split("-")[2] if eid.startswith("fake-evt-") and e.get("recurring") else ""
            if eid in deleted or (series_key and series_key in deleted):
                continue
            if eid in answers:
                ans = answers[eid]
                if ans == "Decline":
                    continue
                e["my_response"] = ans
                if e.get("free_busy") != "Free":
                    e["free_busy"] = "Busy" if ans == "Accept" else "Tentative"
            if series_key and series_key in edited:
                e.update({k: v for k, v in edited[series_key].items() if k not in ("start", "end")})
            if eid in edited:
                e.update(edited[eid])
            if _hit(e, start, end):
                res.append(e)
        return res

    def _event(self, eid, day, at, minutes, subject, location, org, people, fb, cats, recurring=False) -> dict:
        s = datetime.combine(day, time(*map(int, at.split(":"))), local_tz())
        e = s + timedelta(minutes=minutes)
        mine = org == ME
        return {"id": "fake-evt-" + eid, "subject": subject, "start": to_iso(s), "end": to_iso(e), "all_day": False,
                "location": location, "organizer": org, "organizer_name": NAMES.get(org, "Мероприятия банка"),
                "my_response": "Organizer" if mine else "Accept", "free_busy": fb, "cancelled": False,
                "is_meeting": bool(people) or not mine, "type": "Occurrence" if recurring else "Single", "recurring": recurring,
                "categories": cats, "private": False, "reminder": 15,
                "_people": [PEOPLE[i][0] for i in people]}

    def events(self, start: datetime, end: datetime) -> List[dict]:
        return sorted((dict({k: v for k, v in e.items() if not k.startswith("_")}, people_count=_people_count(e))
                       for e in self._all_events(start, end)), key=lambda e: e["start"])

    def bodies(self, ids: Sequence[str]) -> Dict[str, str]:
        out = {}
        for i in ids:
            try:
                e = self.event(i)
            except CalendarError:
                continue
            out[i] = e.get("body_html") or e.get("body") or ""
        return out

    def event(self, event_id: str) -> dict:
        with self._lock:
            shared = self._shared.get(event_id)
        if shared:
            owner = shared["owner"]
            out = {k: v for k, v in shared.items() if not k.startswith("_")}
            people = [owner] + [p for p in shared.get("_people", ()) if p != owner]
            out.update(body="Повестка: статус задач, риски, договорённости.", body_html="", inline={}, attachments=[],
                       required=[{"email": p, "name": NAMES.get(p, p), "response": "Accept"} for p in people],
                       optional=[], rooms=[], series_id=None)
            return out
        when = self.now()
        for e in self._all_events(when - timedelta(days=60), when + timedelta(days=60)):
            if e["id"] == event_id and not event_id.startswith("fake-cal-"):  # приглашения — ниже, с их текстом
                out = {k: v for k, v in e.items() if not k.startswith("_")}
                required = [{"email": p, "name": LOGINS.get(p) or NAMES.get(p, p), "response": "Accept"}
                            for p in e.get("_people", ())]
                optional = [{"email": p, "name": LOGINS.get(p) or NAMES.get(p, p), "response": "NoResponseReceived"}
                            for p in e.get("_optional", ())]
                body = e.get("_body", "Повестка: статус задач, риски, договорённости.")
                body_html, inline, attachments = "", {}, []
                if links.mentioned(e["location"]):  # в месте только «Jazz» — ссылка в тексте, как пишут в Outlook
                    body += "\n\nПодключиться к SberJazz: https://jazz.sberbank.ru/sber-{}".format(_seed(e["subject"]) % 100000)
                if "лидеров" in e["subject"] or "Планирование" in e["subject"]:
                    rnd = random.Random(_seed(event_id))
                    crowd = CROWD if "лидеров" in e["subject"] else CROWD[:9]
                    answers = ["Accept"] * 6 + ["Tentative", "Decline", "NoResponseReceived", "NoResponseReceived"]
                    people = [{"email": a, "name": n, "response": rnd.choice(answers)} for a, n in crowd]
                    required += people[: len(people) * 2 // 3]
                    optional += people[len(people) * 2 // 3:]
                if "релиза" in e["subject"] or "лидеров" in e["subject"]:
                    body_html, inline = RELEASE_HTML if "релиза" in e["subject"] else LEADERS_HTML, {"banner@meetbot": _banner_png()}
                    body = ""
                    attachments = [{"id": "att-plan", "name": "План_релиза_4.2.txt", "size": 248, "content_type": "text/plain; charset=utf-8"}]
                rooms = [{"email": e["_room"], "name": next((n for _, rlist in ROOMS for em, n in rlist if em == e["_room"]), e["_room"]), "response": "Accept"}] if e.get("_room") else []
                out.update(body=body, body_html=body_html, inline=inline, attachments=attachments,
                           required=required, optional=optional, rooms=rooms,
                           series_id="fake-series-" + event_id.split("-")[2] if e["recurring"] else None)
                return out
        for inv in self._invite_list():
            if inv["calendar_id"] == event_id:
                out = {k: v for k, v in inv.items() if k in ("subject", "start", "end", "all_day", "location", "organizer",
                                                            "organizer_name", "recurring", "categories")}
                with self._lock:
                    my = self._answers.get(event_id, "NoResponseReceived")
                out.update(id=event_id, my_response=my, free_busy="Busy" if my == "Accept" else "Tentative",
                           cancelled=False, is_meeting=True, type="Single", private=False, reminder=15,
                           body=inv["body"],
                           body_html=DEMO_HTML if "Демо" in inv["subject"] else "",
                           inline={"banner@meetbot": _banner_png()} if "Демо" in inv["subject"] else {},
                           attachments=[{"id": "att-demo", "name": "Повестка_демо.txt", "size": 192, "content_type": "text/plain; charset=utf-8"}] if "Демо" in inv["subject"] else [],
                           required=inv["required"], optional=inv["optional"], rooms=[], series_id=None)
                return out
        raise NotFound("Встреча не найдена: возможно, её удалили в Outlook")

    def attachment(self, event_id: str, attachment_id: str) -> Optional[tuple]:
        if attachment_id == "att-plan":
            data = "План релиза 4.2\n1. Чек-лист ПСИ\n2. Миграции БД\n3. План отката\n".encode("utf-8")
            return (data, "План_релиза_4.2.txt", "text/plain; charset=utf-8")
        if attachment_id == "att-demo":
            data = "Повестка демо\n- Обзор UI\n- Авто-ответы по категориям\n- Вопросы\n".encode("utf-8")
            return (data, "Повестка_демо.txt", "text/plain; charset=utf-8")
        return None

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
                "location": "https://jazz.sberbank.ru/sber-{}".format(_seed(subject) % 100000), "organizer": org,
                "organizer_name": NAMES[org],
                "calendar_id": "fake-cal-{}".format(idx), "my_response": "NoResponseReceived", "allow_new_time": True,
                "required": [{"email": ME, "name": NAMES[ME], "response": ""}] +
                            [{"email": PEOPLE[i][0], "name": PEOPLE[i][1], "response": ""} for i in people],
                "optional": [], "recurring": False, "categories": []}

    def _cancellation(self) -> dict:
        """Отмена встречи — как её присылает Exchange: без участников и без времени."""
        org = PEOPLE[0][0]
        return {"item_id": "fake-cancel-1", "message_id": "<fake-cancel-1@sigma.example.ru>", "kind": "cancel",
                "subject": "Отменено: Синк по релизу", "sender": org, "sender_name": NAMES[org],
                "received_at": to_iso(self.now() - timedelta(hours=7)), "body": "Встреча отменена.",
                "calendar_id": None}

    def _invite_list(self) -> List[dict]:
        base = [self._invite(i, spec, self.now() - timedelta(hours=6 - i)) for i, spec in enumerate(INVITES, 1)]
        base.append(self._cancellation())
        with self._lock:
            return base + list(self._arrived)

    def invites(self, since: datetime, limit: int = 200) -> List[dict]:
        with self._lock:
            self._polls += 1
            if self._polls > 1 and self._extra:  # новое приглашение на каждый следующий опрос
                idx = len(INVITES) + len(self._arrived) + 1
                self._arrived.append(self._invite(idx, self._extra.pop(0), self.now()))
        return [i for i in self._invite_list() if i["received_at"] >= to_iso(since)][:limit]

    # --- ответы, создание, редактирование и удаление встреч ------------------------
    def respond(self, item_id, calendar_id, answer, message="", proposed_start=None, proposed_end=None,
                send=True, scope="occurrence") -> dict:
        inv = next((i for i in self._invite_list() if i["item_id"] == item_id or i["calendar_id"] == calendar_id), None)
        my = {"accept": "Accept", "tentative": "Tentative", "decline": "Decline"}[answer]
        if inv is not None and inv["kind"] == "request":
            target_id = inv["calendar_id"]
            org = inv["organizer"]
        elif calendar_id:
            ev = self.event(calendar_id)
            target_id = ev["id"]
            org = ev.get("organizer") or ""
        else:
            raise NotFound("Приглашение не найдено: возможно, его удалили или уже ответили в Outlook")
        with self._lock:
            self._answers[target_id] = my
            if send:
                self.sent.append({"to": org, "answer": answer, "message": message,
                                  "proposed_start": to_iso(proposed_start) if proposed_start else None,
                                  "proposed_end": to_iso(proposed_end) if proposed_end else None})
        return {"my_response": my}

    def create_meeting(self, subject, start, end, required, optional=(), room="", location="", body="",
                       all_day=False, free_busy="Busy", private=False, reminder=15, categories=(),
                       recurrence=None) -> dict:
        occ_starts = [start]
        if recurrence and recurrence.get("freq") in ("daily", "weekly", "monthly"):
            freq = recurrence["freq"]
            interval = max(1, int(recurrence.get("interval") or 1))
            count = max(1, min(int(recurrence.get("count") or 6), 30))
            step = timedelta(days=interval if freq == "daily" else 7 * interval if freq == "weekly" else 30 * interval)
            occ_starts = [start + step * i for i in range(count)]
        dur = end - start
        is_meeting = bool(list(required) or list(optional) or room)
        with self._lock:
            base_idx = len(self._created) + 1
            first_ev = None
            for idx, st in enumerate(occ_starts):
                eid = "fake-new-{}{}".format(base_idx, "-{}".format(idx) if len(occ_starts) > 1 else "")
                event = {"id": eid, "subject": subject, "start": to_iso(st), "end": to_iso(st + dur),
                         "all_day": bool(all_day), "location": location, "organizer": ME, "organizer_name": NAMES[ME],
                         "my_response": "Organizer", "free_busy": free_busy or "Busy", "cancelled": False,
                         "is_meeting": is_meeting, "type": "Occurrence" if recurrence else "Single",
                         "recurring": bool(recurrence), "categories": list(categories or []), "private": bool(private),
                         "reminder": reminder,
                         "_people": [a.lower() for a in required],
                         "_optional": [a.lower() for a in optional],
                         "_room": room.lower() if room else "",
                         "_body": body or ""}
                self._created.append(event)
                if first_ev is None:
                    first_ev = event
            if is_meeting:
                self.sent.append({"to": list(required) + list(optional) + ([room] if room else []), "subject": subject})
        return {k: v for k, v in first_ev.items() if not k.startswith("_")}

    def update_event(self, event_id: str, patch: dict, scope: str = "occurrence") -> dict:
        ev = self.event(event_id)
        upd = {}
        for k in ("subject", "all_day", "location", "free_busy", "private", "reminder", "categories"):
            if k in patch:
                upd[k] = patch[k]
        if "start" in patch:
            upd["start"] = to_iso(patch["start"])
        if "end" in patch:
            upd["end"] = to_iso(patch["end"])
        if "body" in patch:
            upd["_body"] = patch["body"]
        if "required" in patch:
            upd["_people"] = [a.lower() for a in patch["required"]]
            upd["is_meeting"] = bool(patch["required"] or patch.get("optional") or patch.get("room"))
        if "optional" in patch:
            upd["_optional"] = [a.lower() for a in patch["optional"]]
        if "room" in patch:
            upd["_room"] = (patch["room"] or "").lower()
        with self._lock:
            key = ("series:" + event_id.split("-")[2]) if (scope == "series" and event_id.startswith("fake-evt-") and ev.get("recurring")) else event_id
            cur = dict(self._edited.get(key, {}))
            cur.update(upd)
            self._edited[key] = cur
        return self.event(event_id)

    def delete_event(self, event_id: str, scope: str = "occurrence", message: str = "") -> dict:
        cancelled = False
        try:
            ev = self.event(event_id)
            cancelled = bool(ev.get("is_meeting") and ev.get("my_response") == "Organizer")
        except CalendarError:
            return {"deleted": True, "cancelled": False}
        with self._lock:
            if scope == "series" and event_id.startswith("fake-evt-") and ev.get("recurring"):
                self._deleted.add("series:" + event_id.split("-")[2])
            elif scope == "series" and event_id.startswith("fake-new-") and ev.get("recurring"):
                prefix = "-".join(event_id.split("-")[:3]) + "-"
                for x in self._created:
                    if x["id"].startswith(prefix):
                        self._deleted.add(x["id"])
            else:
                self._deleted.add(event_id)
            if cancelled:
                self.sent.append({"cancel": event_id, "message": message})
        return {"deleted": True, "cancelled": cancelled}

    def search_people(self, query: str, limit: int = 10) -> List[dict]:
        words = [w for w in query.lower().replace("ё", "е").split() if w]
        out = []
        for email, name in PEOPLE + CROWD + [(ME, NAMES[ME])]:
            hay = (name.lower().replace("ё", "е").split() + [email.lower()])
            if all(any(h.startswith(w) for h in hay) for w in words):
                title, dept = TITLES.get(email, ("Специалист", "Розничный бизнес"))
                out.append({"email": email, "name": name, "title": title, "department": dept})
        return out[:limit]

    def photo(self, email: str) -> Optional[tuple]:
        color = PHOTOS.get(email.lower())
        return (_avatar_png(color), "image/png") if color else None

    # --- другие люди -----------------------------------------------------------
    def free_busy(self, emails: Sequence[str], start: datetime, end: datetime) -> Dict[str, dict]:
        mine = self._all_events(start, end)
        out = {}
        for email in emails:
            email_l = email.lower()
            if email_l == ME:
                out[email] = {"blocks": [_block(e) for e in mine if e["free_busy"] != "Free"],
                              "working_hours": _work_hours(email_l)}
            elif email_l in NAMES or email_l in CROWD_EMAILS or email_l.startswith("room-"):
                blocks = [_block(e) for e in mine
                          if email_l in e.get("_people", ()) or email_l in e.get("_optional", ())
                          or email_l == e.get("_room")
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
        email_l = email.lower()
        if email_l in FULL_ACCESS:
            events = []
            for e in self._all_events(start, end):
                if email_l in e.get("_people", ()) or e["organizer"] == email_l:
                    events.append(dict(e, id="fake-shr-{}-{}".format(email_l.split("@")[0], e["id"]), owner=email_l,
                                       my_response="Organizer" if e["organizer"] == email_l else "Accept"))
            for i, b in enumerate(self._random_busy(email_l, start, end)):
                org = PEOPLE[_seed(email_l, b["start"]) % len(PEOPLE)][0]
                events.append({"id": "fake-shr-{}-r{}-{}".format(email_l.split("@")[0], i, b["start"][:16]),
                               "subject": b["subject"] or "Рабочая встреча", "start": b["start"], "end": b["end"],
                               "all_day": False, "location": "К32 · 301", "organizer": org,
                               "organizer_name": NAMES.get(org, org), "my_response": "Accept",
                               "free_busy": b["busy_type"], "cancelled": False, "is_meeting": True, "type": "Single",
                               "recurring": False, "categories": [], "private": False, "owner": email_l,
                               "_people": [org, email_l]})
            with self._lock:
                self._shared.update((e["id"], e) for e in events)
            return {"mode": "full", "events": sorted(({k: v for k, v in e.items() if not k.startswith("_")}
                                                      for e in events), key=lambda e: e["start"])}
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


# --- описания встреч в духе Outlook: баннер из вложения, таблица, картинка из интернета ----------------------
_STYLE = """<style>
.hdr { background: #21a038; color: #fff; padding: 16px 22px; border-radius: 8px 8px 0 0; font: 600 18px Segoe UI, Arial }
.box { border: 1px solid #e1e1e1; border-top: 0; border-radius: 0 0 8px 8px; padding: 16px 22px }
table.t { border-collapse: collapse; width: 100%; margin: 10px 0 }
table.t td, table.t th { border: 1px solid #e1e1e1; padding: 6px 10px; text-align: left }
table.t th { background: #f5f5f5 }
.ok { color: #107c10; font-weight: 600 } .warn { color: #c50f1f; font-weight: 600 }
</style>"""
RELEASE_HTML = _STYLE + """<div class="hdr">Приёмка релиза 24.12 · ПСИ</div>
<div class="box"><img src="cid:banner@meetbot" alt="Платёжный шлюз" width="560">
<p>Коллеги, добрый день! На приёмке пройдём по чек-листу ПСИ и решим, выкатываем ли релиз.</p>
<table class="t"><tr><th>Компонент</th><th>Версия</th><th>Статус</th></tr>
<tr><td>Платёжный шлюз</td><td>2.14.0</td><td class="ok">готов</td></tr>
<tr><td>Антифрод</td><td>1.9.3</td><td class="warn">замечания</td></tr>
<tr><td>Личный кабинет</td><td>5.2.1</td><td class="ok">готов</td></tr></table>
<p>Отчёт ПСИ: <a href="https://wiki.example.com/psi/24-12">wiki.example.com/psi/24-12</a></p>
<p><img src="https://tracker.example.com/pixel.gif" width="1" height="1"> <b>Видеовстреча SberJazz</b><br>
<a href="https://jazz.sberbank.ru/sber-psi-2412?psw=Q1w2">Подключиться к конференции</a></p></div>"""
LEADERS_HTML = _STYLE + """<div class="hdr" style="background:#5b2bb5">Встреча лидеров · итоги квартала</div>
<div class="box"><img src="cid:banner@meetbot" width="560"><ol><li>Итоги квартала — председатель правления</li>
<li>Стратегия 2027 — блок технологий</li><li>Вопросы из зала</li></ol>
<p style="color:#605e5c">Трансляция для регионов: <a href="https://video.example.com/live">video.example.com/live</a></p></div>"""
DEMO_HTML = _STYLE + """<div class="hdr" style="background:#0f6cbd">Демо «Быстрые переводы»</div>
<div class="box"><img src="cid:banner@meetbot" width="560"><p>Покажем <b>PAY-1182</b> и <b>PAY-1190</b> перед релизом.</p>
<p><img src="https://cdn.example.com/demo/screen.png" width="320"></p></div>"""


def _png(width: int, height: int, pixel) -> bytes:
    rows = b"".join(b"\x00" + b"".join(bytes(pixel(x, y)) for x in range(width)) for y in range(height))
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


_BANNER = None


def _banner_png() -> str:
    """Баннер описания встречи: зелёная волна, как картинка из письма Outlook."""
    global _BANNER
    if _BANNER is None:
        def px(x, y):
            wave = 40 + int(18 * ((x / 37.0) % 2 - 1) ** 2 * 2)
            return (0x21, 0xa0, 0x38) if y > wave else (0xe9, 0xf7, 0xec) if (x // 24 + y // 24) % 2 else (0xd3, 0xef, 0xda)
        _BANNER = "data:image/png;base64," + base64.b64encode(_png(560, 90, px)).decode()
    return _BANNER


def _avatar_png(color) -> bytes:
    """Портрет-заглушка 96×96: силуэт на цветном фоне."""
    def px(x, y):
        head = (x - 48) ** 2 + (y - 38) ** 2 < 18 ** 2
        body = (x - 48) ** 2 / 34 ** 2 + (y - 100) ** 2 / 36 ** 2 < 1
        return (0xf5, 0xf5, 0xf7) if head or body else color
    return _png(96, 96, px)
