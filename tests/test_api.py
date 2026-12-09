"""python3 -m unittest discover -s tests"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from meetbot import categories as cats, stats, workhours  # noqa: E402
from meetbot.app import Handler  # noqa: E402
from meetbot.db import Database  # noqa: E402
from meetbot.fake import ME, FakeCalendar  # noqa: E402
from meetbot.gigacode import GigaCode, GigaCodeError, Profile  # noqa: E402
from meetbot.llm import LLMClient, LLMError  # noqa: E402
from meetbot.slots import find_free_slots, local_tz, parse_iso  # noqa: E402
from meetbot.worker import Worker  # noqa: E402
from fake_gigacode import FakeBackend  # noqa: E402


class Api(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fake = FakeCalendar()
        cls.worker = Worker(Database(os.path.join(tempfile.mkdtemp(), "meet.db")), lambda: cls.fake)
        cls.worker.poll_once()
        Handler.worker = cls.worker
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.base = "http://127.0.0.1:{}".format(cls.httpd.server_port)

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def call(self, method, path, body=None, headers=None):
        data = json.dumps(body).encode() if body is not None else None
        h = {"Content-Type": "application/json"}
        h.update(headers or {})
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read() or b"{}"), r.headers
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}"), e.headers

    def test_health(self):
        status, data, _ = self.call("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(data["exchange"]["state"], "ok")
        self.assertTrue(data["exchange"]["fake"])
        self.assertEqual(data["llm"]["state"], "not_configured")  # логин GigaCode ещё не задан
        self.assertIn("hint", data["llm"])

    def test_events_period_and_detail(self):
        status, data, _ = self.call("GET", "/api/events")
        self.assertEqual(status, 200)
        self.assertTrue(data["events"])
        starts = [e["start"] for e in data["events"]]
        self.assertEqual(starts, sorted(starts))
        ev = next(e for e in data["events"] if e["is_meeting"])
        status, detail, _ = self.call("GET", "/api/event?id=" + urllib.request.quote(ev["id"]))
        self.assertEqual(status, 200)
        self.assertTrue(detail["required"])
        self.assertEqual(self.call("GET", "/api/event")[0], 400)
        self.assertEqual(self.call("GET", "/api/events?start=nope")[0], 400)
        start = datetime.now(timezone.utc)
        long_q = "/api/events?start={}&end={}".format(
            urllib.request.quote(start.isoformat()), urllib.request.quote((start + timedelta(days=90)).isoformat()))
        self.assertEqual(self.call("GET", long_q)[0], 400)

    def test_invites_list_and_detail(self):
        status, data, _ = self.call("GET", "/api/invites")
        self.assertEqual(status, 200)
        invites = data["invites"]
        self.assertGreaterEqual(len(invites), 4)
        omega = next(i for i in invites if "Омегой" in i["subject"])
        self.assertIn("Daily stand-up команды платежей", [c["subject"] for c in omega["conflicts"]])
        status, detail, _ = self.call("GET", "/api/invites/{}".format(omega["id"]))
        self.assertEqual(status, 200)
        self.assertEqual(detail["status"], "seen")
        self.assertTrue(detail["free_slots"])
        self.assertTrue(detail["attendees_busy"])
        self.assertNotIn(ME, [a["email"] for a in detail["attendees_busy"]])
        for slot in detail["free_slots"]:
            self.assertGreaterEqual(parse_iso(slot["start"]), datetime.now(timezone.utc) - timedelta(minutes=1))
        status, upd, _ = self.call("POST", "/api/invites/{}/status".format(omega["id"]), {"status": "done"})
        self.assertEqual(upd["status"], "done")
        self.assertEqual(self.call("POST", "/api/invites/{}/status".format(omega["id"]), {"status": "x"})[0], 400)
        self.assertEqual(self.call("GET", "/api/invites/999999")[0], 404)

    def test_respond_to_invites(self):
        invites = self.call("GET", "/api/invites")[1]["invites"]
        demo = next(i for i in invites if "Демо" in i["subject"])
        status, data, _ = self.call("POST", "/api/invites/{}/respond".format(demo["id"]),
                                    {"answer": "accept", "message": "Буду"})
        self.assertEqual(status, 200, data)
        self.assertEqual((data["status"], data["my_response"], data["answered"]["message"]), ("done", "Accept", "Буду"))
        self.assertEqual(self.fake.sent[-1]["answer"], "accept")
        ev = self.call("GET", "/api/events?start={}&end={}".format(
            urllib.request.quote(demo["start"]), urllib.request.quote(demo["end"])))[1]["events"]
        mine = next(e for e in ev if e["id"] == demo["calendar_id"])
        self.assertEqual((mine["my_response"], mine["free_busy"]), ("Accept", "Busy"))

        breakfast = next(i for i in invites if "Завтрак" in i["subject"])
        ps = parse_iso(breakfast["start"]) + timedelta(days=1)
        new_time = {"proposed_start": ps.isoformat(), "proposed_end": (ps + timedelta(minutes=30)).isoformat()}
        # другое время с «принять» не предлагают, и нужны оба конца
        self.assertEqual(self.call("POST", "/api/invites/{}/respond".format(breakfast["id"]),
                                   dict(new_time, answer="accept"))[0], 400)
        self.assertEqual(self.call("POST", "/api/invites/{}/respond".format(breakfast["id"]),
                                   {"answer": "decline", "proposed_start": ps.isoformat()})[0], 400)
        self.assertEqual(self.call("POST", "/api/invites/{}/respond".format(breakfast["id"]), {"answer": "maybe"})[0], 400)
        status, data, _ = self.call("POST", "/api/invites/{}/respond".format(breakfast["id"]),
                                    dict(new_time, answer="decline", message="Предлагаю завтра"))
        self.assertEqual(status, 200, data)
        self.assertEqual(data["my_response"], "Decline")
        self.assertEqual(parse_iso(self.fake.sent[-1]["proposed_start"]), ps)
        ev = self.call("GET", "/api/events?start={}&end={}".format(
            urllib.request.quote(breakfast["start"]), urllib.request.quote(breakfast["end"])))[1]["events"]
        self.assertNotIn(breakfast["calendar_id"], [e["id"] for e in ev])  # отклонённая встреча ушла из календаря
        self.assertEqual(self.call("POST", "/api/invites/999999/respond", {"answer": "accept"})[0], 404)

    def test_create_meeting(self):
        slot = self.call("POST", "/api/slots", {"attendees": ["sidorov.mk@sigma.example.ru"], "duration": 30,
                                                "count": 1})[1]["slots"][0]
        body = {"subject": "Синк по релизу", "start": slot["start"], "end": slot["end"],
                "attendees": ["sidorov.mk@sigma.example.ru", ME], "room": "room-k32-301@sigma.example.ru",
                "location": "К32 · 301", "body": "Повестка: риски релиза"}
        status, ev, _ = self.call("POST", "/api/meetings", body)
        self.assertEqual(status, 201, ev)
        self.assertEqual((ev["subject"], ev["my_response"]), ("Синк по релизу", "Organizer"))
        self.assertEqual(self.fake.sent[-1]["to"], ["sidorov.mk@sigma.example.ru", "room-k32-301@sigma.example.ru"])
        # слот теперь занят и у меня, и у участника, и у переговорной
        again = self.call("POST", "/api/slots", {"attendees": ["sidorov.mk@sigma.example.ru"], "duration": 30,
                                                 "from": slot["start"], "count": 1})[1]["slots"][0]
        self.assertNotEqual(again["start"], slot["start"])
        fb = self.call("GET", "/api/freebusy?emails=room-k32-301@sigma.example.ru&start={}&end={}".format(
            urllib.request.quote(slot["start"]), urllib.request.quote(slot["end"])))[1]
        self.assertIn("Синк по релизу", [b["subject"] for b in fb["people"]["room-k32-301@sigma.example.ru"]["blocks"]])
        for bad in (dict(body, subject=" "), dict(body, end=body["start"]),
                    dict(body, attendees=["nope"]), dict(body, start="вчера")):
            self.assertEqual(self.call("POST", "/api/meetings", bad)[0], 400, bad)

    def test_personal_event_edit_delete_recurrence_and_search(self):
        tomorrow = (datetime.now(timezone.utc) + timedelta(days=1)).replace(hour=10, minute=0, second=0, microsecond=0)
        status, ev, _ = self.call("POST", "/api/meetings", {
            "subject": "Фокус-время", "start": tomorrow.isoformat(),
            "end": (tomorrow + timedelta(hours=1)).isoformat(),
            "attendees": [], "free_busy": "OOF", "private": True, "reminder": 10,
            "categories": ["Личное"], "recurrence": {"freq": "weekly", "interval": 1, "count": 3},
        })
        self.assertEqual(status, 201, ev)
        self.assertEqual((ev["free_busy"], ev["private"], ev["reminder"], ev["recurring"]), ("OOF", True, 10, True))
        # поиск находит созданную встречу
        st_s, found, _ = self.call("GET", "/api/events/search?q=" + urllib.request.quote("Фокус"))
        self.assertEqual(st_s, 200)
        self.assertTrue(any(e["id"] == ev["id"] for e in found["events"]))
        # редактирование встречи
        st_p, upd, _ = self.call("PATCH", "/api/event", {
            "id": ev["id"], "subject": "Фокус-время (обновлено)", "free_busy": "Free", "reminder": None,
        })
        self.assertEqual(st_p, 200, upd)
        self.assertEqual((upd["subject"], upd["free_busy"], upd["reminder"]), ("Фокус-время (обновлено)", "Free", None))
        # удаление всей серии
        st_d, deleted, _ = self.call("DELETE", "/api/event?id=" + urllib.request.quote(ev["id"]) + "&scope=series")
        self.assertEqual(st_d, 200, deleted)
        self.assertTrue(deleted["deleted"])

    def test_event_direct_respond_and_accept_silent_category(self):
        # прямой ответ на любую встречу в календаре (в т.ч. без отправки письма)
        self.call("POST", "/api/poll", {})
        inv = self.call("GET", "/api/invites")[1]["invites"][0]
        sent_before = len(self.fake.sent)
        st, res, _ = self.call("POST", "/api/event/respond", {
            "id": inv["calendar_id"], "answer": "accept", "send": False,
        })
        self.assertEqual(st, 200, res)
        self.assertEqual((res["my_response"], res["sent"]), ("Accept", False))
        self.assertEqual(len(self.fake.sent), sent_before)
        # accept_silent как целевое действие в категории
        old_cats = self.call("GET", "/api/categories")[1]["categories"]
        try:
            st_c, cats_res, _ = self.call("PUT", "/api/categories", {"categories": [{
                "name": "Тихие", "color": "#0070eb", "outlook": [], "words": ["синк"], "organizers": [],
                "prompt": "", "when_free": "accept_silent", "when_busy": "accept_silent",
                "mode": "suggest", "message": "",
            }]})
            self.assertEqual(st_c, 200, cats_res)
            self.assertEqual(cats_res["categories"][0]["when_free"], "accept_silent")
            self.assertEqual(cats_res["categories"][0]["when_busy"], "accept_silent")
            dec = cats.decide(cats_res["categories"][0], False, None)
            self.assertEqual((dec["answer"], dec["send"]), ("accept", False))
        finally:
            self.call("PUT", "/api/categories", {"categories": old_cats})

    def test_attachment_download(self):
        now = datetime.now(timezone.utc)
        evs = self.call("GET", "/api/events?start={}&end={}".format(
            urllib.request.quote((now - timedelta(days=7)).isoformat()),
            urllib.request.quote((now + timedelta(days=14)).isoformat())))[1]["events"]
        rel = next((e for e in evs if "релиза" in e["subject"] or "лидеров" in e["subject"]), None)
        self.assertIsNotNone(rel)
        detail = self.call("GET", "/api/event?id=" + urllib.request.quote(rel["id"]))[1]
        self.assertTrue(detail["attachments"])
        att = detail["attachments"][0]
        req = urllib.request.Request(
            "{}/api/attachment?event_id={}&attachment_id={}".format(
                self.base, urllib.request.quote(rel["id"]), urllib.request.quote(att["id"])))
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            self.assertIn("План релиза", resp.read().decode("utf-8"))

    def test_assistant_feed_chat_and_commit(self):
        st, feed, _ = self.call("GET", "/api/assistant/feed")
        self.assertEqual(st, 200, feed)
        self.assertIn("briefing", feed)
        # создание черновика встречи через чат
        st_c, chat, _ = self.call("POST", "/api/assistant/chat", {
            "text": "Поставь 30 минут с Петровой на следующей неделе после обеда обсудить архитектуру интеграции"
        })
        self.assertEqual(st_c, 200, chat)
        self.assertEqual(chat["reply"]["kind"], "draft")
        self.assertTrue(chat["reply"]["payload"]["slots"])
        invalid, _, _ = self.call("POST", "/api/assistant/commit", {
            "message_id": chat["reply"]["id"], "slot_index": 99
        })
        self.assertEqual(invalid, 400)
        # подтверждение черновика -> создаёт встречу, затем удаляем её, чтобы не мешать другим тестам
        st_m, committed, _ = self.call("POST", "/api/assistant/commit", {
            "message_id": chat["reply"]["id"], "slot_index": 0
        })
        self.assertEqual(st_m, 200, committed)
        self.assertTrue(committed["message"]["payload"]["committed"])
        repeated, same, _ = self.call("POST", "/api/assistant/commit", {
            "message_id": chat["reply"]["id"], "slot_index": 0
        })
        self.assertEqual(repeated, 200, same)
        self.assertNotIn("event", same)
        self.call("DELETE", "/api/event?id=" + urllib.request.quote(committed["event"]["id"]))
        # вопрос по свободным окнам; аудита в чате больше нет — нагрузка на странице «Статистика»
        st_q, q_res, _ = self.call("POST", "/api/assistant/chat", {"text": "Свободные окна завтра"})
        self.assertEqual(st_q, 200, q_res)
        self.assertEqual(q_res["reply"]["kind"], "text")
        self.assertNotIn("фокус", q_res["reply"]["text"].lower())
        st_a, a_res, _ = self.call("POST", "/api/assistant/chat", {"text": "Аудит нагрузки недели"})
        self.assertEqual(st_a, 200, a_res)
        self.assertNotEqual(a_res["reply"]["kind"], "audit")
        self.assertNotIn("week_stats", self.call("GET", "/api/assistant/feed")[1])

    def test_working_hours_from_outlook(self):
        me = self.call("GET", "/api/me")[1]["working_hours"]
        self.assertEqual((me["source"], me["start"], me["end"], me["days"]), ("outlook", "09:00", "18:00", [0, 1, 2, 3, 4]))
        tz = datetime.now().astimezone().tzinfo
        # Волкова на 2 часа восточнее: её 9–18 — это мои 7–16; Кузнецова работает с 10. Общее окно — 10–16 у меня.
        data = self.call("POST", "/api/slots", {"attendees": ["volkova.ns@omega.example.ru", "kuznetsova.eo@sigma.example.ru"],
                                                "duration": 60, "count": 10, "days": 10})[1]
        self.assertEqual(len(data["slots"]), 10)
        for slot in data["slots"]:
            s, e = parse_iso(slot["start"]).astimezone(tz), parse_iso(slot["end"]).astimezone(tz)
            self.assertLess(s.weekday(), 5, slot)
            self.assertGreaterEqual(s.hour, 10, slot)
            self.assertLessEqual((e.hour, e.minute), (16, 0), slot)
        volkova = next(a for a in data["attendees"] if a["email"].startswith("volkova"))
        self.assertEqual(volkova["working_hours"]["utc_offset"],
                         int(datetime.now(tz).utcoffset().total_seconds() // 60) + 120)
        fb = self.call("GET", "/api/freebusy?emails=volkova.ns@omega.example.ru,morozov.pa@sigma.example.ru")[1]["people"]
        self.assertTrue(fb["volkova.ns@omega.example.ru"]["work"])
        self.assertNotIn("work", fb["morozov.pa@sigma.example.ru"])  # в Outlook не задано — без ограничений

        # источник «настройки»: мои часы из настроек, Outlook не используется
        self.call("PUT", "/api/settings", {"work_hours_source": "settings", "work_start": "11:00"})
        try:
            self.assertEqual(self.call("GET", "/api/me")[1]["working_hours"]["start"], "11:00")
            slots = self.call("POST", "/api/slots", {"attendees": ["volkova.ns@omega.example.ru"], "duration": 60,
                                                     "count": 20, "days": 10})[1]["slots"]
            self.assertTrue(all(parse_iso(x["start"]).astimezone(tz).hour >= 11 for x in slots))
            # часы Волковой из Outlook больше не ограничивают: есть окна после 16:00 по-моему
            self.assertTrue(any(parse_iso(x["end"]).astimezone(tz).hour >= 17 for x in slots))
            self.assertEqual(self.call("PUT", "/api/settings", {"work_hours_source": "x"})[0], 400)
        finally:
            self.call("PUT", "/api/settings", {"work_hours_source": "outlook", "work_start": "09:00"})

    def test_poll_brings_new_invite(self):
        before = len(self.call("GET", "/api/invites")[1]["invites"])
        status, data, _ = self.call("POST", "/api/poll")
        self.assertEqual(status, 200)
        after = len(self.call("GET", "/api/invites")[1]["invites"])
        self.assertEqual(after, before + data["added"])

    def test_slots(self):
        status, data, _ = self.call("POST", "/api/slots", {
            "attendees": ["petrova.av@sigma.example.ru", "volkova.ns@omega.example.ru"], "duration": 60, "count": 3})
        self.assertEqual(status, 200, data)
        self.assertEqual(len(data["slots"]), 3)
        self.assertEqual([a["email"] for a in data["attendees"]][0], ME)
        fb = self.call("GET", "/api/freebusy?emails=petrova.av@sigma.example.ru,volkova.ns@omega.example.ru&start={}"
                       "&end={}".format(urllib.request.quote(data["slots"][0]["start"]),
                                        urllib.request.quote(data["slots"][-1]["end"])))[1]
        for slot in data["slots"]:
            s, e = parse_iso(slot["start"]), parse_iso(slot["end"])
            self.assertEqual(e - s, timedelta(minutes=60))
            for info in fb["people"].values():
                for b in info["blocks"]:
                    if b["busy_type"] != "Free":
                        self.assertFalse(parse_iso(b["start"]) < e and parse_iso(b["end"]) > s, (slot, b))
        bad = self.call("POST", "/api/slots", {"attendees": ["not-an-email"], "duration": 30})
        self.assertEqual(bad[0], 400)
        self.assertEqual(bad[1]["error"]["code"], "invalid_request")
        unknown = self.call("POST", "/api/slots", {"attendees": ["nobody@sigma.example.ru"]})[1]
        self.assertFalse(next(a for a in unknown["attendees"] if a["email"] == "nobody@sigma.example.ru")["ok"])

    def test_rooms_and_shared(self):
        self.assertTrue(self.call("GET", "/api/rooms")[1]["lists"][0]["rooms"])
        status, data, _ = self.call("GET", "/api/calendars/shared?email=kuznetsova.eo@sigma.example.ru")
        self.assertEqual(status, 200)
        self.assertEqual((data["mode"], data["name"]), ("busy", "Кузнецова Елена"))
        # календарь открыт целиком: темы, места, ссылки Jazz, а встречу можно открыть с составом
        data = self.call("GET", "/api/calendars/shared?email=sidorov.mk@sigma.example.ru")[1]
        self.assertEqual((data["mode"], data["name"]), ("full", "Сидоров Максим"))
        self.assertTrue(all(e["id"] and e["owner"] == "sidorov.mk@sigma.example.ru" for e in data["events"]))
        self.assertTrue(any(e["subject"] == "Daily stand-up команды платежей" and e["online"]["kind"] == "jazz"
                            for e in data["events"]))
        status, detail, _ = self.call("GET", "/api/event?id=" + urllib.request.quote(data["events"][0]["id"]))
        self.assertEqual(status, 200, detail)
        self.assertIn("sidorov.mk@sigma.example.ru", [p["email"] for p in detail["required"]])

    def test_names_instead_of_logins(self):
        self.assertEqual(self.call("GET", "/api/me")[1]["name"], "Иванов Иван")
        events = self.call("GET", "/api/events")[1]["events"]
        one = next(e for e in events if e["subject"] == "1:1 с руководителем")
        detail = self.call("GET", "/api/event?id=" + urllib.request.quote(one["id"]))[1]
        self.assertEqual([p["name"] for p in detail["required"]], ["Морозов Павел"])  # в Exchange пришёл логин MorozovPA

    def test_cancellation_has_every_field(self):
        invites = self.call("GET", "/api/invites")[1]["invites"]
        cancel = next(i for i in invites if i["kind"] == "cancel")
        self.assertEqual((cancel["required"], cancel["optional"], cancel["start"]), ([], [], None))
        self.assertEqual(cancel["organizer"], cancel["sender"])
        status, data, _ = self.call("GET", "/api/invites/{}".format(cancel["id"]))
        self.assertEqual((status, data["required"]), (200, []))

    def test_accept_without_reply(self):
        invites = self.call("GET", "/api/invites")[1]["invites"]
        inv = next(i for i in invites if "INC-4821" in i["subject"])
        url = "/api/invites/{}/respond".format(inv["id"])
        self.assertEqual(self.call("POST", url, {"answer": "accept", "send": False, "message": "Буду"})[0], 400)
        self.assertEqual(self.call("POST", url, {"answer": "accept", "send": "no"})[0], 400)
        before = len(self.fake.sent)
        status, data, _ = self.call("POST", url, {"answer": "accept", "send": False})
        self.assertEqual(status, 200, data)
        self.assertEqual((data["my_response"], data["answered"]["sent"]), ("Accept", False))
        self.assertEqual(len(self.fake.sent), before)  # организатору ничего не ушло

    def test_settings(self):
        status, data, _ = self.call("GET", "/api/settings")
        self.assertEqual(data["llm_base"], "gigacode.sberbank.ru")
        self.assertNotIn("llm_backend", data)
        status, data, _ = self.call("PUT", "/api/settings", {"llm_login": "user@sigma.sbrf.ru", "work_days": [4, 0, 0],
                                                             "llm_backend": "proxy", "llm_api_key_set": False})
        self.assertEqual(status, 200, data)  # поля прежних версий от старой вкладки не мешают
        self.assertEqual((data["llm_login"], data["work_days"]), ("user@sigma.sbrf.ru", [0, 4]))
        cert = os.path.join(tempfile.mkdtemp(), "root.crt")
        open(cert, "w").close()
        self.assertEqual(self.call("PUT", "/api/settings", {"llm_ca_file": cert})[0], 200)
        self.assertEqual(self.worker.gigacode.profile.ca_file, cert)  # свой сертификат GigaCode, не Exchange
        self.call("PUT", "/api/settings", {"llm_ca_file": ""})
        self.call("PUT", "/api/settings", {"llm_login": "", "work_days": [0, 1, 2, 3, 4]})
        for bad in ({"work_start": "19:00"}, {"llm_base": "http://evil.example"}, {"llm_login": "a b"},
                    {"llm_ca_file": "/нет/такого/файла.crt"},
                    {"poll_seconds": 1}, {"nope": 1}, {"ews_server": "https://x"}, {"polling_enabled": "yes"}):
            self.assertEqual(self.call("PUT", "/api/settings", bad)[0], 400, bad)

    def test_debug_journal(self):
        backend = FakeBackend().start()
        self.addCleanup(backend.server_close)
        self.addCleanup(backend.shutdown)
        self.call("DELETE", "/api/debug/log")
        try:
            url = self.call("POST", "/api/llm/login", {"llm_base": backend.base, "llm_login": "user@sigma.sbrf.ru"})[1]["login_url"]
            urllib.request.urlopen(url).read()
            self.call("POST", "/api/llm/test", {"prompt": "работает?"})
            status, log, _ = self.call("GET", "/api/debug/log?kind=llm")
            self.assertEqual(status, 200, log)
            first = log["items"][0]
            self.assertEqual((first["purpose"], first["status"], first["model"], first["title"]),
                             ("Пробный запрос из настроек", "ok", "Fake-1", "работает?"))
            item = self.call("GET", "/api/debug/log/{}".format(first["id"]))[1]
            self.assertEqual(item["data"]["request"]["messages"], [{"role": "user", "content": "работает?"}])
            self.assertEqual(item["data"]["response"], "echo: работает?")
            self.assertNotIn(self.worker.gigacode.profile.device_code, json.dumps(item))  # секретов в журнале нет
            # категория: правила не подошли, спросили модель — видно и правила, и запрос к модели
            inv = next(i for i in self.call("GET", "/api/invites")[1]["invites"] if "Омегой" in i["subject"])
            cats = [{"name": "Релизы", "words": ["релиз"]}, {"name": "Интеграции", "prompt": "встречи про интеграции"}]
            self.call("POST", "/api/categories/test", {"categories": cats, "invite_id": inv["id"], "llm": True})
            row = self.call("GET", "/api/debug/log?kind=category")[1]["items"][0]
            self.assertEqual((row["purpose"], row["title"]), ("Проверка категорий", inv["subject"]))
            data = self.call("GET", "/api/debug/log/{}".format(row["id"]))[1]["data"]
            self.assertEqual([st["hits"] for st in data["steps"]], [[], []])
            self.assertTrue(data["llm"]["asked"])
            self.assertIn("Интеграции: встречи про интеграции", data["llm"]["prompt"])
            self.assertTrue(data["llm"]["answer"].startswith("echo: "))
            self.assertEqual(data["result"]["by"], "none")
            linked = self.call("GET", "/api/debug/log/{}".format(data["llm"]["log_id"]))[1]
            self.assertEqual(linked["purpose"], "Категория приглашения")
            # правило сработало — модель не спрашивали, видно какое правило
            self.call("POST", "/api/categories/test", {"categories": [{"name": "Омега", "words": ["омег"]}], "invite_id": inv["id"]})
            data = self.call("GET", "/api/debug/log/{}".format(self.call("GET", "/api/debug/log?kind=category")[1]["items"][0]["id"]))[1]["data"]
            self.assertEqual((data["result"]["by"], data["steps"][0]["hits"][0]["value"]), ("rules", "омег"))
            self.assertFalse(data["llm"]["asked"])
            counts = self.call("GET", "/api/debug/log")[1]["counts"]
            self.assertEqual((counts["llm"], counts["category"]), (2, 2))
            self.assertEqual(self.call("GET", "/api/debug/log?q=" + urllib.request.quote("Омег"))[1]["items"][0]["kind"], "category")
            # журнал выключен — новых записей нет
            self.call("PUT", "/api/settings", {"debug_log": False})
            self.call("POST", "/api/llm/test", {"prompt": "ещё"})
            self.assertEqual(self.call("GET", "/api/debug/log")[1]["counts"]["all"], 4)
            for bad in ("?kind=x", "?status=x", "?before=a"):
                self.assertEqual(self.call("GET", "/api/debug/log" + bad)[0], 400, bad)
            self.assertEqual(self.call("GET", "/api/debug/log/999999")[0], 404)
            self.call("DELETE", "/api/debug/log")
            self.assertEqual(self.call("GET", "/api/debug/log")[1]["items"], [])
        finally:
            self.call("PUT", "/api/settings", {"llm_base": "gigacode.sberbank.ru", "llm_login": "", "debug_log": True})

    def test_gigacode_login_api(self):
        backend = FakeBackend().start()
        self.addCleanup(backend.server_close)
        self.addCleanup(backend.shutdown)
        try:
            status, data, _ = self.call("POST", "/api/llm/login", {"llm_base": backend.base,
                                                                   "llm_login": "user@sigma.sbrf.ru"})
            self.assertEqual(status, 200, data)
            self.assertEqual(data["state"], "needs_login")
            self.assertIn("/connect?code=", data["login_url"])
            self.assertEqual(self.worker.db.get_state("gigacode")["device_code"], self.worker.gigacode.profile.device_code)
            urllib.request.urlopen(data["login_url"]).read()
            status, data, _ = self.call("GET", "/api/llm/check")
            self.assertTrue(data["ready"], data)
            self.assertEqual(data["models"], ["Fake-1", "Fake-2"])
            self.assertEqual(data["model_list"], [{"id": "Fake-1", "label": ""}, {"id": "Fake-2", "label": "Fake Pro"}])
            self.assertEqual(self.call("GET", "/api/llm/check?reload=1")[1]["models"], ["Fake-1", "Fake-2"])
            status, data, _ = self.call("POST", "/api/llm/test", {"prompt": "работает?"})
            self.assertEqual((status, data["response"]), (200, "echo: работает?"))
            status, data, _ = self.call("POST", "/api/llm/logout")
            self.assertEqual(data["state"], "needs_login")
        finally:
            self.call("PUT", "/api/settings", {"llm_base": "gigacode.sberbank.ru", "llm_login": ""})

    def test_host_and_cors(self):
        self.assertEqual(self.call("GET", "/api/health", headers={"Host": "evil.example"})[0], 403)
        self.assertEqual(self.call("GET", "/api/health", headers={"Origin": "https://evil.example"})[0], 403)
        _, _, headers = self.call("GET", "/api/health", headers={"Origin": "http://localhost:5173"})
        self.assertEqual(headers["Access-Control-Allow-Origin"], "http://localhost:5173")


    def test_event_description_like_outlook(self):
        _, data, _ = self.call("GET", "/api/events")
        rel = next(e for e in data["events"] if "релиза" in e["subject"])
        self.assertEqual(rel["category"], "Релизы и ПСИ")
        self.assertRegex(rel["color"], r"^#[0-9a-f]{6}$")
        q = "/api/event?id=" + urllib.request.quote(rel["id"])
        _, ev, _ = self.call("GET", q)
        self.assertNotIn("body_html", ev)
        self.assertNotIn("inline", ev)
        self.assertIn("data:image/png;base64,", ev["doc"])      # баннер из вложения подставлен
        self.assertNotIn("cid:", ev["doc"])
        self.assertIn("tracker.example.com", ev["doc"])         # картинки из интернета показаны сразу
        self.assertEqual(ev["blocked"], 0)
        self.assertIn("Content-Security-Policy", ev["doc"])
        _, hidden, _ = self.call("GET", q + "&remote=0")
        self.assertNotIn("tracker.example.com", hidden["doc"])
        self.assertEqual(hidden["blocked"], 1)
        # длинный список участников с разными ответами
        leaders = next(e for e in data["events"] if "лидеров" in e["subject"])
        _, big, _ = self.call("GET", "/api/event?id=" + urllib.request.quote(leaders["id"]))
        self.assertGreater(len(big["required"]) + len(big["optional"]), 30)
        self.assertGreater(len({p["response"] for p in big["required"] + big["optional"]}), 2)
        self.assertEqual(big["category"], "Общебанковское")

    def test_people_search(self):
        status, data, _ = self.call("GET", "/api/people?q=" + urllib.request.quote("петр"))
        self.assertEqual(status, 200)
        self.assertEqual(data["people"][0]["email"], "petrova.av@sigma.example.ru")
        self.assertEqual(data["people"][0]["title"], "Руководитель команды")
        _, data, _ = self.call("GET", "/api/people?q=" + urllib.request.quote("волкова н"))
        self.assertEqual([p["name"] for p in data["people"]], ["Волкова Наталья"])
        _, data, _ = self.call("GET", "/api/people?q=" + urllib.request.quote("Кры"))
        self.assertTrue(1 < len(data["people"]) <= 10)
        _, data, _ = self.call("GET", "/api/people?q=ivanov")
        self.assertEqual(data["people"], [])  # себя не предлагаем
        self.assertEqual(self.call("GET", "/api/people?q=a")[0], 400)

    def test_photo(self):
        req = urllib.request.Request(self.base + "/api/photo?email=petrova.av@sigma.example.ru")
        with urllib.request.urlopen(req, timeout=10) as r:
            self.assertEqual(r.headers["Content-Type"], "image/png")
            self.assertIn("sandbox", r.headers["Content-Security-Policy"])
            self.assertTrue(r.read().startswith(b"\x89PNG"))
        self.assertEqual(self.call("GET", "/api/photo?email=morozov.pa@sigma.example.ru")[0], 204)
        self.assertEqual(self.call("GET", "/api/photo?email=not-an-email")[0], 400)

    def test_categories_api(self):
        status, data, _ = self.call("GET", "/api/categories")
        self.assertEqual(status, 200)
        original = data["categories"]
        self.assertTrue(any(c["name"] == "Общебанковское" for c in original))
        try:
            bad = [dict(original[0], color="red")]
            self.assertEqual(self.call("PUT", "/api/categories", {"categories": bad})[0], 400)
            dup = [original[0], dict(original[0])]
            self.assertEqual(self.call("PUT", "/api/categories", {"categories": dup})[0], 400)
            new = original + [{"name": "Омега", "color": "#00A3A3", "organizers": "@omega.example.ru", "words": "",
                               "when_busy": "propose"}]
            status, saved, _ = self.call("PUT", "/api/categories", {"categories": new})
            self.assertEqual(status, 200)
            omega = saved["categories"][-1]
            self.assertEqual((omega["color"], omega["organizers"], omega["mode"]), ("#00a3a3", ["@omega.example.ru"], "suggest"))
            status, t, _ = self.call("POST", "/api/invites/triage")
            self.assertEqual(status, 200)
            _, inv, _ = self.call("GET", "/api/invites")
            sync = next(i for i in inv["invites"] if "Омегой" in i["subject"])
            self.assertEqual(sync["category"], "Омега")
            self.assertEqual(sync["category_reason"], "организатор @omega.example.ru")
        finally:
            self.call("PUT", "/api/categories", {"categories": original})
            self.call("POST", "/api/invites/triage")


    def test_jazz_links(self):
        _, data, _ = self.call("GET", "/api/events")
        daily = next(e for e in data["events"] if "stand-up" in e["subject"])
        self.assertEqual(daily["location"], "Jazz")
        self.assertEqual(daily["online"]["kind"], "jazz")
        self.assertTrue(daily["online"]["url"].startswith("https://jazz.sberbank.ru/"))
        retro = next(e for e in data["events"] if "Ретро" in e["subject"])
        self.assertEqual(retro["location"], "Jazz")              # «JAZZ https://…» → «Jazz»
        rel = next(e for e in data["events"] if "релиза" in e["subject"])
        # в месте «К32 · 512 / JAZZ», ссылка только в описании — её дочитывают, чтобы кнопка была и в сетке
        self.assertEqual((rel["online"]["kind"], rel["location"]), ("jazz", "К32 · 512 · Jazz"))
        one = next(e for e in data["events"] if e["subject"] == "1:1 с руководителем")
        self.assertEqual((one["online"]["kind"], one["location"]), ("jazz", "Jazz"))  # в месте только «Jazz»
        _, ev, _ = self.call("GET", "/api/event?id=" + urllib.request.quote(rel["id"]))
        self.assertEqual(ev["online"]["url"], "https://jazz.sberbank.ru/sber-psi-2412?psw=Q1w2")  # из href в HTML
        self.assertEqual(ev["location"], "К32 · 512 · Jazz")
        _, inv, _ = self.call("GET", "/api/invites")
        self.assertTrue(all(i["online"]["kind"] == "jazz" for i in inv["invites"] if i["kind"] == "request"))
        bad = self.call("PUT", "/api/settings", {"jazz_link": "jazz.sberbank.ru/x"})
        self.assertEqual(bad[0], 400)

    def test_meeting_with_my_jazz_link(self):
        link = "https://jazz.sberbank.ru/sber-ivanov?psw=1"
        self.assertEqual(self.call("PUT", "/api/settings", {"jazz_link": link})[0], 200)
        try:
            # далеко вперёд, чтобы не занять окна, которые ищут другие тесты
            start = (datetime.now(timezone.utc) + timedelta(days=45)).replace(minute=0, second=0, microsecond=0)
            status, ev, _ = self.call("POST", "/api/meetings", {
                "subject": "Созвон по Jazz", "start": start.isoformat(), "end": (start + timedelta(minutes=30)).isoformat(),
                "attendees": ["petrova.av@sigma.example.ru"], "location": "К32 · 301", "online": True})
            self.assertEqual(status, 201)
            self.assertEqual(ev["online"]["url"], link)
            self.assertEqual(ev["location"], "К32 · 301 · Jazz")
        finally:
            self.call("PUT", "/api/settings", {"jazz_link": ""})


class LinksTest(unittest.TestCase):
    def test_find_and_tidy(self):
        from meetbot import links
        self.assertEqual(links.find("https://jazz.sberbank.ru/sber-abc?psw=x.")["url"], "https://jazz.sberbank.ru/sber-abc?psw=x")
        both = links.find("https://teams.microsoft.com/l/meetup-join/1", "или https://jazz.sberbank.ru/x")
        self.assertEqual(both["kind"], "jazz")                    # Jazz важнее Teams
        self.assertEqual(links.find('<a href="https://jazz.sberbank.ru/room">тут</a>')["url"], "https://jazz.sberbank.ru/room")
        self.assertIsNone(links.find("К32 · 512", "https://wiki.example.com/page"))
        j = links.find("https://jazz.sberbank.ru/x")
        self.assertEqual(links.tidy_location("К32 · 512; https://jazz.sberbank.ru/x", j), "К32 · 512 · Jazz")
        self.assertEqual(links.tidy_location("К32 · 512 / JAZZ", j), "К32 · 512 · Jazz")
        self.assertEqual(links.tidy_location("SberJazz", j), "Jazz")
        self.assertEqual(links.tidy_location("Переговорная 5, Джаз", j), "Переговорная 5 · Jazz")
        self.assertTrue(links.mentioned("К32 / JAZZ"))
        self.assertFalse(links.mentioned("JAZZ https://jazz.sberbank.ru/x"))
        self.assertFalse(links.mentioned("К32 · 512"))
        self.assertEqual(links.tidy_location("JAZZ https://jazz.sberbank.ru/x", j), "Jazz")


class CategoriesTest(unittest.TestCase):
    def setUp(self):
        self.fake = FakeCalendar()
        self.worker = Worker(Database(os.path.join(tempfile.mkdtemp(), "meet.db")), lambda: self.fake)

    def test_rules_order_and_reasons(self):
        c = cats.clean(cats.DEFAULT_CATEGORIES)
        self.assertEqual(cats.classify(c, {"subject": "Квартал", "categories": ["общебанковское"]})[1],
                         "категория Outlook «Общебанковское»")
        self.assertEqual(cats.classify(c, {"subject": "Разбор INC-1"})[0]["name"], "Инциденты")
        self.assertEqual(cats.classify(c, {"subject": "Обед", "body": "по желанию"})[0]["name"], "Необязательные")
        self.assertIsNone(cats.classify(c, {"subject": "Синк"})[0])
        with self.assertRaises(ValueError):
            cats.clean([{"name": "x", "organizers": ["не адрес"]}])
        with self.assertRaises(ValueError):
            cats.clean([{"name": "x", "when_busy": "explode"}])

    def test_decisions(self):
        cat = cats.clean([{"name": "A", "when_free": "accept", "when_busy": "propose", "message": "Занят"}])[0]
        slot = {"start": "2030-01-01T10:00:00+00:00", "end": "2030-01-01T11:00:00+00:00"}
        self.assertEqual(cats.decide(cat, False, None)["answer"], "accept")
        self.assertEqual(cats.decide(cat, False, None)["message"], "")
        busy = cats.decide(cat, True, slot)
        self.assertEqual((busy["answer"], busy["proposed"], busy["message"]), ("decline", slot, "Занят"))
        self.assertIsNone(cats.decide(cat, True, slot, allow_new_time=False)["proposed"])
        self.assertIsNone(cats.decide(cats.clean([{"name": "B"}])[0], True, slot))

    def test_llm_fallback_parse(self):
        c = cats.clean(cats.DEFAULT_CATEGORIES)
        self.assertIn("Релизы и ПСИ", cats.llm_prompt(c, {"subject": "x"}))
        self.assertEqual(cats.parse_llm('ответ: {"category": "инциденты"}', c)["name"], "Инциденты")
        self.assertIsNone(cats.parse_llm('{"category": "none"}', c))
        self.assertIsNone(cats.parse_llm('{"category": "Общебанковское"}', c))  # без описания модель её не выбирает

    def test_auto_reply_proposes_common_slot_when_busy(self):
        w = self.worker
        w.save_categories([{"name": "Омега", "organizers": ["@omega.example.ru"], "when_free": "accept",
                            "when_busy": "propose", "mode": "auto", "message": "Это время занято"}])
        w.poll_once()
        inv = next(i for i in w.db.invites() if "Омегой" in i["subject"])
        # «Синк с Омегой» в 10:00 накладывается на ежедневный стендап — время занято
        self.assertEqual(inv["status"], "done")
        self.assertEqual(inv["answered"]["by"], "auto")
        self.assertEqual(inv["answered"]["answer"], "decline")
        self.assertEqual(inv["answered"]["message"], "Это время занято")
        sent = self.fake.sent[-1]
        self.assertEqual(sent["answer"], "decline")
        self.assertIsNotNone(sent["proposed_start"])
        self.assertGreaterEqual(parse_iso(sent["proposed_start"]), datetime.now(timezone.utc))
        # другие приглашения без категории не тронуты
        self.assertTrue(all(i["status"] != "done" for i in w.db.invites() if "Омегой" not in i["subject"]))

    def test_auto_reply_switch_and_suggest_mode(self):
        w = self.worker
        # тестовый календарь строится от сегодняшней даты: разбор может совпасть с другой встречей —
        # поэтому категория принимает и когда время занято
        w.save_categories([{"name": "Инциденты", "words": ["INC-"], "when_free": "accept", "when_busy": "accept_silent",
                            "mode": "auto"}])
        w.db.save_settings({"auto_reply": False})
        w.poll_once()
        inc = next(i for i in w.db.invites() if "INC-" in i["subject"])
        self.assertNotEqual(inc["status"], "done")
        self.assertEqual(inc["decision"]["answer"], "accept")
        self.assertTrue(inc["decision"]["auto"])
        self.assertEqual(self.fake.sent, [])
        w.db.save_settings({"auto_reply": True})
        self.assertEqual(w.triage_all(), {"updated": 4, "sent": 1})
        self.assertEqual(w.db.invite(inc["id"])["answered"]["by"], "auto")


class SlotsTest(unittest.TestCase):
    def test_skips_busy_and_weekend(self):
        tz = datetime.now().astimezone().tzinfo
        friday = datetime(2026, 12, 11, 9, 0, tzinfo=tz)
        busy = [{"start": friday.isoformat(), "end": (friday + timedelta(hours=9)).isoformat()}]
        slots = find_free_slots(busy, friday, timedelta(hours=1), "09:00", "18:00", 1)
        self.assertEqual(parse_iso(slots[0]["start"]).astimezone(tz), datetime(2026, 12, 14, 9, 0, tzinfo=tz))


try:
    import exchangelib  # noqa: F401
except ImportError:  # на машине без exchangelib проверяется только тестовый календарь
    exchangelib = None


@unittest.skipIf(exchangelib is None, "нет exchangelib")
class ExchangeReplyTest(unittest.TestCase):
    """Ответ на приглашение через exchangelib на подставном элементе: что именно уходит в EWS."""

    def calendar(self, item):
        from meetbot.exchange import ExchangeCalendar
        cal = ExchangeCalendar.__new__(ExchangeCalendar)
        cal._fresh = lambda item_id: item if item_id == "req-1" else None
        return cal

    def test_reply_kwargs(self):
        calls = []

        class Item:
            def accept(self, **kw): calls.append(("accept", kw))
            def tentatively_accept(self, **kw): calls.append(("tentative", kw))
            def decline(self, **kw): calls.append(("decline", kw))

        cal = self.calendar(Item())
        self.assertEqual(cal.respond("req-1", None, "accept")["my_response"], "Accept")
        self.assertEqual(calls[-1], ("accept", {"message_disposition": "SendAndSaveCopy"}))
        start = datetime(2026, 12, 10, 14, 0, tzinfo=timezone(timedelta(hours=3)))
        cal.respond("gone", "req-1", "tentative", "Можно позже?", start, start + timedelta(hours=1))
        name, kw = calls[-1]
        self.assertEqual(name, "tentative")
        self.assertEqual(str(kw["body"]), "Можно позже?")
        self.assertEqual(kw["proposed_start"].isoformat(), "2026-12-10T11:00:00+00:00")
        from meetbot.exchange import CalendarError
        with self.assertRaises(CalendarError):
            cal.respond("gone", "gone-too", "decline")


class PhotoServiceTest(unittest.TestCase):
    def test_parse_and_payload(self):
        import base64

        from exchangelib.util import xml_to_str

        from meetbot.exchange import _photo_service
        svc_cls = _photo_service()
        svc = svc_cls.__new__(svc_cls)
        payload = xml_to_str(svc.get_payload("a@b.ru", "HR96x96"))
        self.assertIn("GetUserPhoto", payload)
        self.assertIn("a@b.ru", payload)
        body = ('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>'
                '<GetUserPhotoResponse ResponseClass="Success" xmlns="http://schemas.microsoft.com/exchange/services/2006/messages">'
                '<ResponseCode>NoError</ResponseCode><HasChanged>true</HasChanged><PictureData>{}</PictureData>'
                '</GetUserPhotoResponse></s:Body></s:Envelope>').format(base64.b64encode(b"\xff\xd8\xffjpeg").decode())

        class Resp:
            def iter_content(self):
                return iter([body.encode()])
        _, soap = svc._get_soap_parts(Resp())
        out = [svc._elem_to_obj(e) for e in svc._get_elements_in_response(svc._get_soap_messages(soap))]
        self.assertEqual(out, [b"\xff\xd8\xffjpeg"])


class WorkHoursTest(unittest.TestCase):
    BERLIN = {"bias": -60,
              "standard": {"bias": 0, "time": "03:00", "occurrence": 5, "month": 10, "weekday": 6},
              "daylight": {"bias": -60, "time": "02:00", "occurrence": 5, "month": 3, "weekday": 6}}

    def test_offsets_with_daylight_saving(self):
        from meetbot.workhours import utc_offset
        utc = timezone.utc
        self.assertEqual(utc_offset({"bias": -180, "standard": None, "daylight": None}, datetime(2026, 7, 1, tzinfo=utc)), 180)
        self.assertEqual(utc_offset(self.BERLIN, datetime(2026, 1, 15, tzinfo=utc)), 60)
        self.assertEqual(utc_offset(self.BERLIN, datetime(2026, 7, 15, tzinfo=utc)), 120)
        # 2026: летнее время с 29 марта 01:00 UTC до 25 октября 01:00 UTC
        self.assertEqual(utc_offset(self.BERLIN, datetime(2026, 3, 29, 0, 59, tzinfo=utc)), 60)
        self.assertEqual(utc_offset(self.BERLIN, datetime(2026, 3, 29, 1, 1, tzinfo=utc)), 120)
        self.assertEqual(utc_offset(self.BERLIN, datetime(2026, 10, 25, 0, 59, tzinfo=utc)), 120)
        self.assertEqual(utc_offset(self.BERLIN, datetime(2026, 10, 25, 1, 1, tzinfo=utc)), 60)

    def test_intervals(self):
        from meetbot.workhours import intervals, off_blocks
        utc = timezone.utc
        wh = {"periods": [{"days": [0, 1, 2, 3, 4], "start": "09:00", "end": "18:00"}],
              "tz": {"bias": -180, "standard": None, "daylight": None}}
        mon = datetime(2026, 12, 7, tzinfo=utc)
        got = intervals(wh, mon, mon + timedelta(days=7))
        self.assertEqual(len(got), 5)
        self.assertEqual(got[0], (datetime(2026, 12, 7, 6, tzinfo=utc), datetime(2026, 12, 7, 15, tzinfo=utc)))
        blocks = off_blocks(wh, mon, mon + timedelta(days=1))
        self.assertEqual([(b["start"], b["end"]) for b in blocks],
                         [("2026-12-07T00:00:00+00:00", "2026-12-07T06:00:00+00:00"),
                          ("2026-12-07T15:00:00+00:00", "2026-12-08T00:00:00+00:00")])
        summer = dict(wh, tz=self.BERLIN)
        july = datetime(2026, 7, 6, tzinfo=utc)  # понедельник
        self.assertEqual(intervals(summer, july, july + timedelta(days=1))[0][0], datetime(2026, 7, 6, 7, tzinfo=utc))

    @unittest.skipIf(exchangelib is None, "нет exchangelib")
    def test_from_ews(self):
        from lxml import etree
        from exchangelib.properties import FreeBusyView
        from meetbot.workhours import from_ews
        xml = ('<m:FreeBusyView xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" '
               'xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types">'
               '<t:FreeBusyViewType>Detailed</t:FreeBusyViewType><t:WorkingHours><t:TimeZone><t:Bias>-60</t:Bias>'
               '<t:StandardTime><t:Bias>0</t:Bias><t:Time>03:00:00</t:Time><t:DayOrder>5</t:DayOrder><t:Month>10</t:Month>'
               '<t:DayOfWeek>Sunday</t:DayOfWeek></t:StandardTime><t:DaylightTime><t:Bias>-60</t:Bias><t:Time>02:00:00'
               '</t:Time><t:DayOrder>5</t:DayOrder><t:Month>3</t:Month><t:DayOfWeek>Sunday</t:DayOfWeek></t:DaylightTime>'
               '</t:TimeZone><t:WorkingPeriodArray><t:WorkingPeriod><t:DayOfWeek>Monday Tuesday Wednesday Thursday'
               '</t:DayOfWeek><t:StartTimeInMinutes>540</t:StartTimeInMinutes><t:EndTimeInMinutes>1080'
               '</t:EndTimeInMinutes></t:WorkingPeriod><t:WorkingPeriod><t:DayOfWeek>Friday</t:DayOfWeek>'
               '<t:StartTimeInMinutes>540</t:StartTimeInMinutes><t:EndTimeInMinutes>1440</t:EndTimeInMinutes>'
               '</t:WorkingPeriod></t:WorkingPeriodArray></t:WorkingHours></m:FreeBusyView>')
        wh = from_ews(FreeBusyView.from_xml(etree.fromstring(xml.encode()), None))
        self.assertEqual(wh["periods"], [{"days": [0, 1, 2, 3], "start": "09:00", "end": "18:00"},
                                         {"days": [4], "start": "09:00", "end": "24:00"}])
        self.assertEqual(wh["tz"], self.BERLIN)


class GigaCodeTest(unittest.TestCase):
    """Встроенный клиент GigaCode против имитации контура: вход по ссылке, токен, каталог, чат OpenAI."""

    def setUp(self):
        self.backend = FakeBackend().start()
        self.saved = []
        self.gc = GigaCode(on_profile_change=self.saved.append)
        self.gc.configure(self.backend.base, "user@sigma.sbrf.ru")

    def tearDown(self):
        self.backend.shutdown()
        self.backend.server_close()

    def test_login_token_models_and_chat(self):
        with self.assertRaises(GigaCodeError) as cm:
            self.gc.token()
        self.assertTrue(cm.exception.needs_login)
        url = self.gc.start_login()
        self.assertIn("/connect?code=", url)
        code = self.gc.profile.device_code
        self.assertEqual(len(code), 64)
        self.assertEqual(self.saved[-1].device_code, code)  # meetbot хранит device_code в базе
        st = self.gc.status()
        self.assertEqual(st["state"], "needs_login")
        self.assertNotIn(code, json.dumps({k: v for k, v in st.items() if k != "login_url"}))
        urllib.request.urlopen(url).read()  # пользователь вошёл в браузере
        self.assertEqual(self.gc.models(), ["Fake-1", "Fake-2"])
        self.assertEqual(self.gc.status()["state"], "ready")
        client = LLMClient(self.gc)
        self.assertEqual(client.complete("привет", "ты ассистент", history=[
            {"role": "user", "content": "раньше"}, {"role": "assistant", "content": "ответ"},
            {"role": "tool", "content": "мимо"}]), "echo: привет")
        body = self.backend.chat_bodies[-1]
        self.assertEqual(body["model"], "Fake-1")  # «default» → первая модель каталога
        self.assertEqual([m["role"] for m in body["messages"]], ["system", "user", "assistant", "user"])
        self.assertFalse(body["stream"])
        self.assertEqual(self.backend.auth_bodies[-1]["login"], "user@sigma.sbrf.ru")
        out = client.chat({"model": "Fake-2", "messages": [{"role": "user", "content": "x"}], "temperature": 0})
        self.assertEqual(out["choices"][0]["message"]["content"], "echo: x")
        self.assertEqual((self.backend.chat_bodies[-1]["model"], self.backend.chat_bodies[-1]["temperature"]),
                         ("Fake-2", 0))
        self.backend.revoke_next_chat = True  # токен отозвали раньше срока: обновим и повторим
        self.assertEqual(client.complete("снова"), "echo: снова")
        self.assertTrue(client.check()["ready"])

    def test_account_change_needs_new_login_and_logout(self):
        self.gc.start_login()
        code = self.gc.profile.device_code
        self.gc.configure(self.backend.base, "USER@sigma.sbrf.ru")  # тот же логин другим регистром
        self.assertEqual(self.gc.profile.device_code, code)
        self.gc.configure(self.backend.base, "other@sigma.sbrf.ru")
        self.assertEqual(self.gc.profile.device_code, "")
        self.gc.use_device_code("abc")
        self.gc.logout()
        self.assertEqual(self.gc.profile.device_code, "")
        with self.assertRaises(LLMError) as cm:
            LLMClient(self.gc).complete("x")
        self.assertIn("«Войти»", str(cm.exception))

    def test_worker_imports_existing_login_once(self):
        from meetbot import worker as wmod
        w = Worker(Database(os.path.join(tempfile.mkdtemp(), "m.db")), FakeCalendar)
        orig = wmod.import_existing_login
        wmod.import_existing_login = lambda: {"base": self.backend.base, "login": "u@x", "device_code": "d" * 64}
        try:
            self.assertTrue(w.import_gigacode_login())
            self.assertFalse(w.import_gigacode_login())  # второй раз не ищем
        finally:
            wmod.import_existing_login = orig
        self.assertEqual((w.db.settings()["llm_base"], w.db.settings()["llm_login"]), (self.backend.base, "u@x"))
        again = Worker(w.db, FakeCalendar)  # перезапуск meetbot: вход сохранился в базе
        self.assertEqual(again.gigacode.profile.device_code, "d" * 64)
        self.assertEqual(again.gigacode.profile.login, "u@x")

    def test_login_from_machine_and_certificate(self):
        from meetbot.gigacode import _as_login, guess_login
        self.assertEqual(_as_login("12345678@sigma.example.ru"), "12345678@sigma.example.ru")
        self.assertEqual(_as_login("sigma.example.ru@12345678"), "12345678@sigma.example.ru")
        for bad in ("localuser", "a@b", "", "x@y@z"):
            self.assertIsNone(_as_login(bad), bad)
        d = tempfile.mkdtemp()
        os.mkdir(os.path.join(d, "87654321@sigma.example.ru"))
        from unittest import mock
        with mock.patch("getpass.getuser", return_value="local"), mock.patch("os.path.expanduser", return_value="/home/local"):
            self.assertEqual(guess_login(d), "87654321@sigma.example.ru")
        with self.assertRaises(GigaCodeError) as cm:
            GigaCode(Profile(base="https://g.example", login="u@x.ru", ca_file=os.path.join(d, "нет.crt")))._ssl_context()
        self.assertIn("сертификат", str(cm.exception))
        pem = os.path.join(d, "root.pem")
        with open(pem, "w") as f:
            f.write("not a cert")
        with self.assertRaises(GigaCodeError):
            GigaCode(Profile(ca_file=pem))._ssl_context()
        GigaCode(Profile(ca_file=d))._ssl_context()  # папка с сертификатами тоже подходит

    def test_base_and_import(self):
        from meetbot.gigacode import import_existing_login, normalize_base
        self.assertEqual(normalize_base("gigacode.sberbank.ru/api/v2/config"), "https://gigacode.sberbank.ru")
        for bad in ("http://evil.example", "https://u:p@x.ru", ""):
            with self.assertRaises(ValueError):
                normalize_base(bad)
        d = tempfile.mkdtemp()
        proxy, cli = os.path.join(d, "state.json"), os.path.join(d, "device_id")
        self.assertEqual(import_existing_login(proxy, cli), {})
        with open(cli, "w") as f:
            f.write("c" * 64 + "\n")
        self.assertEqual(import_existing_login(proxy, cli), {"device_code": "c" * 64})
        with open(proxy, "w") as f:
            json.dump({"base": "https://g.example", "login": "u@x", "device_code": "p" * 64, "insecure": True}, f)
        self.assertEqual(import_existing_login(proxy, cli), {"base": "https://g.example", "login": "u@x",
                                                             "device_code": "p" * 64})


if __name__ == "__main__":
    unittest.main()


class LoginTest(unittest.TestCase):
    def test_is_login(self):
        from meetbot.worker import is_login
        for name in ("", "IIvanov", "SBRF\\IIvanov", "ivanov.ii", "ivanov.ii@sigma.example.ru", "MorozovPA"):
            self.assertTrue(is_login(name, "ivanov.ii@sigma.example.ru"), name)
        for name in ("Иванов Иван Иванович", "Ivanov, Ivan", "Петрова"):
            self.assertFalse(is_login(name, "ivanov.ii@sigma.example.ru"), name)

    def test_ews_timezone_patch(self):
        from exchangelib import EWSTimeZone
        from meetbot.exchange import _patch_ews_timezones
        _patch_ews_timezones()
        self.assertEqual(str(EWSTimeZone.from_ms_id("UTC+3")), "Europe/Moscow")
        self.assertEqual(str(EWSTimeZone.from_ms_id("UTC+05:00")), "Etc/GMT-5")
        self.assertEqual(str(EWSTimeZone.from_ms_id("(UTC+03:00) Moscow")), "Europe/Moscow")
        self.assertEqual(str(EWSTimeZone.from_ms_id("tzone://Microsoft/Custom")), "UTC")


class SilentReply(unittest.TestCase):
    """«Принять без ответа» в настоящем Exchange: SaveOnly с папкой, лишний черновик ответа удаляется."""

    def test_save_only_reply_has_folder_and_drops_draft(self):
        from unittest import mock
        try:
            from exchangelib.items import SAVE_ONLY
        except ImportError:
            self.skipTest("нет exchangelib")
        from meetbot.exchange import ExchangeCalendar

        src = ExchangeCalendar.__new__(ExchangeCalendar)
        src.account = account = mock.MagicMock()
        item = mock.MagicMock(id="AAA", changekey="CK", type="Single")
        src._fresh = lambda i: item if i else None
        draft = mock.MagicMock(is_draft=True, item_class="IPM.Schedule.Meeting.Resp.Pos")
        meeting = mock.MagicMock(is_draft=False, item_class="IPM.Appointment")
        account.fetch.return_value = [draft, meeting]
        with mock.patch("exchangelib.items.AcceptItem") as accept:
            accept.return_value.send.return_value = [mock.MagicMock(id="D1", changekey="c1"),
                                                     mock.MagicMock(id="AAA", changekey="CK")]
            out = src.respond("AAA", None, "accept", send=False)
        self.assertEqual(out, {"my_response": "Accept"})
        self.assertIs(accept.call_args.kwargs["folder"], account.drafts)
        accept.return_value.send.assert_called_once_with(message_disposition=SAVE_ONLY)
        draft.delete.assert_called_once()
        meeting.delete.assert_not_called()
        item.accept.assert_not_called()


class Mentions(unittest.TestCase):
    """«/Фамилия» в чате: контакты, поиск по падежу, точные участники и «после 14:00»."""
    setUpClass = classmethod(Api.setUpClass.__func__)
    tearDownClass = classmethod(Api.tearDownClass.__func__)
    call = Api.call

    def test_contacts_inflected_search_and_rank(self):
        db = Database(os.path.join(tempfile.mkdtemp(), "c.db"))
        db.contacts_upsert([{"email": "Lykov.AV@sber.example", "name": "Лыков Андрей Викторович"},
                            {"email": "lykova.ea@sber.example", "name": "Лыкова Елена"}], "outlook")
        self.assertEqual({p["email"] for p in db.contacts_search("Лыковым")},
                         {"lykov.av@sber.example", "lykova.ea@sber.example"})
        self.assertEqual(db.contacts_search("лыкова")[0]["email"], "lykova.ea@sber.example")
        self.assertEqual(db.contacts_search("lykov.av")[0]["name"], "Лыков Андрей Викторович")
        db.contact_used("lykov.av@sber.example")
        self.assertEqual(db.contacts_search("Лык")[0]["email"], "lykov.av@sber.example")
        db.contacts_upsert([{"email": "lykov.av@sber.example", "name": ""}], "invite")  # пустое ФИО не затирает
        self.assertEqual(db.contacts_search("Лыков")[0]["name"], "Лыков Андрей Викторович")

    def test_people_search_inflected_and_contacts_api(self):
        status, data, _ = self.call("GET", "/api/people?q=" + urllib.request.quote("Петровой"))
        self.assertEqual(status, 200)
        self.assertEqual(data["people"][0]["name"], "Петрова Анна")
        status, data, _ = self.call("POST", "/api/contacts", {"email": "new.person@omega.example.ru", "name": "Новиков Пётр"})
        self.assertEqual((status, data["contacts"][0]["name"]), (200, "Новиков Пётр"))
        status, data, _ = self.call("GET", "/api/people?q=" + urllib.request.quote("Новикову"))
        self.assertIn("new.person@omega.example.ru", [p["email"] for p in data["people"]])
        self.assertEqual(self.call("POST", "/api/contacts", {"email": "nope"})[0], 400)
        status, data, _ = self.call("DELETE", "/api/contacts?email=new.person@omega.example.ru")
        self.assertTrue(data["deleted"])

    def test_chat_mentions_are_exact_attendees_after_time(self):
        body = {"text": "поставь встречу на завтра после 14:00 c Сидоровым",
                "mentions": [{"email": "sidorov.mk@sigma.example.ru", "name": "Сидоров Максим", "label": "Сидоровым"}]}
        status, data, _ = self.call("POST", "/api/assistant/chat", body)
        self.assertEqual(status, 200)
        reply = data["reply"]
        self.assertEqual(reply["kind"], "draft")
        self.assertEqual([a["email"] for a in reply["payload"]["attendees"]], ["sidorov.mk@sigma.example.ru"])
        from meetbot.slots import local_tz
        first = parse_iso(reply["payload"]["slots"][0]["start"]).astimezone(local_tz())
        self.assertGreaterEqual((first.hour, first.minute), (14, 0))
        self.assertEqual(data["user"]["payload"]["mentions"][0]["email"], "sidorov.mk@sigma.example.ru")
        bad = dict(body, mentions=[{"email": "x"}])
        self.assertEqual(self.call("POST", "/api/assistant/chat", bad)[0], 400)

    def test_after_hours_is_not_duration(self):
        from meetbot.assistant import _parse_schedule_params
        from meetbot.slots import local_tz
        now = datetime(2026, 12, 8, 10, 0, tzinfo=local_tz())
        duration, start, days, _h, _t = _parse_schedule_params("поставь встречу завтра после 14 часов на 1 час", now)
        self.assertEqual((duration, start.hour, start.day, days), (60, 14, 9, 1))
        duration, start, *_ = _parse_schedule_params("созвон с 15:30 на 45 минут завтра", now)
        self.assertEqual((duration, start.hour, start.minute), (45, 15, 30))


class DayContext(unittest.TestCase):
    """Единый контекст на день: прошлые реплики дня уходят модели в messages."""

    def setUp(self):
        self.worker = Worker(Database(os.path.join(tempfile.mkdtemp(), "m.db")), FakeCalendar)
        db = self.worker.db
        db.add_chat_message("user", "text", "Что у меня с Петровой?")
        db.add_chat_message("assistant", "text", "Завтра в 11:00 синк с Петровой Анной.")
        self.q = db.add_chat_message("user", "text", "А можно его перенести?")

    def test_proxy_gets_todays_history(self):
        from meetbot import assistant
        seen = {}

        class Model:
            def complete(self, prompt, system="", timeout=None, history=None):
                seen.update(prompt=prompt, history=history, system=system)
                return "ok"
        self.worker.llm = lambda **_: Model()
        now = datetime.now(timezone.utc)
        self.assertEqual(assistant.ask_with_context(self.worker, "вопрос", now, self.q["id"]), "ok")
        self.assertEqual([h["role"] for h in seen["history"]], ["user", "assistant"])
        self.assertIn("Петровой Анной", seen["history"][1]["content"])
        self.assertIn("разговор", seen["system"])


class CategoryEditor(unittest.TestCase):
    """Страница категорий: живой предпросмотр черновика, проверка на встрече, переменные в комментарии."""
    setUpClass = classmethod(Api.setUpClass.__func__)
    tearDownClass = classmethod(Api.tearDownClass.__func__)
    call = Api.call
    OMEGA = {"name": "Омега", "color": "#00a3a3", "organizers": ["@omega.example.ru"], "when_free": "accept",
             "when_busy": "decline", "mode": "suggest", "message": "{имя}, не смогу на «{тема}» ({когда}). {новое_время}"}

    def test_render_and_unknown_variable(self):
        item = {"subject": "Синк", "organizer_name": "Волкова Наталья Сергеевна", "start": "2026-12-10T07:00:00+00:00",
                "end": "2026-12-10T07:30:00+00:00"}
        text = cats.render("{имя}, не смогу на «{тема}» {когда}. {новое_время}", item)
        self.assertTrue(text.startswith("Наталья, не смогу на «Синк» чт 10 декабря, "), text)
        self.assertTrue(text.endswith("."), text)  # пустое {новое_время} не оставляет хвост из пробелов
        self.assertEqual(cats.render("Без переменных", item), "Без переменных")
        saved = self.call("GET", "/api/categories")[1]["categories"]
        self.addCleanup(self.call, "PUT", "/api/categories", {"categories": saved})
        status, data, _ = self.call("PUT", "/api/categories", {"categories": [dict(self.OMEGA, message="Привет, {кто}")]})
        self.assertEqual(status, 400)
        self.assertIn("{кто}", data["error"]["message"])
        self.assertEqual(self.call("PUT", "/api/categories", {"categories": [self.OMEGA]})[0], 200)

    def test_preview_of_unsaved_draft(self):
        draft = [{"name": "", "words": ["завтрак"]}, {"name": "Неформальное", "words": ["Завтрак", "нет-такого-слова"]}]
        status, data, _ = self.call("POST", "/api/categories/preview", {"categories": draft})
        self.assertEqual(status, 200, data)
        breakfast = next(it for it in data["items"] if "Завтрак" in it["subject"])
        self.assertEqual((breakfast["category"], breakfast["why"]), (0, "в тексте «завтрак»"))
        self.assertEqual(breakfast["also"], [{"index": 1, "why": "в тексте «Завтрак»"}])  # перехвачено категорией выше
        self.assertEqual(data["counts"][1]["words"], {"Завтрак": 1})
        self.assertNotIn(ME, [o["email"] for o in data["organizers"]])  # себя в подсказках организаторов нет
        self.assertIn("имя", [v["name"] for v in data["variables"]])
        self.assertNotIn("body", breakfast)
        self.assertEqual(self.call("POST", "/api/categories/preview", {"categories": "x"})[0], 400)
        self.assertEqual(self.call("POST", "/api/categories/preview", {"categories": [], "days": 0})[0], 400)

    def test_check_on_invite_and_event(self):
        inv = next(i for i in self.call("GET", "/api/invites")[1]["invites"] if "Омегой" in i["subject"])
        status, res, _ = self.call("POST", "/api/categories/test", {"categories": [self.OMEGA], "invite_id": inv["id"]})
        self.assertEqual(status, 200, res)
        self.assertEqual((res["category"], res["by"], res["busy"]), (0, "rules", True))  # совпадает со стендапом
        self.assertTrue(res["conflicts"])
        self.assertEqual(res["decision"]["answer"], "decline")
        self.assertTrue(res["decision"]["message"].startswith("Наталья, не смогу на «{}»".format(inv["subject"])),
                        res["decision"]["message"])
        nothing = self.call("POST", "/api/categories/test", {"categories": [], "invite_id": inv["id"]})[1]
        self.assertEqual((nothing["category"], nothing["by"], nothing["decision"]), (None, "none", None))
        events = self.call("POST", "/api/categories/preview", {"categories": []})[1]["items"]
        ev = next(it for it in events if it["kind"] == "event")
        status, res, _ = self.call("POST", "/api/categories/test", {"categories": [{"name": "Все", "words": [ev["subject"]]}],
                                                                     "event_id": ev["event_id"]})
        self.assertEqual((status, res["kind"], res["category"]), (200, "event", 0))
        self.assertEqual(self.call("POST", "/api/categories/test", {"categories": []})[0], 400)
        self.assertEqual(self.call("POST", "/api/categories/test", {"categories": [], "invite_id": 99999})[0], 404)
        self.assertEqual(self.call("POST", "/api/categories/test", {"categories": [], "invite_id": inv["id"], "llm": "да"})[0], 400)


class Stats(unittest.TestCase):
    """Статистика: только встречи с другими людьми; записи, где я один, — отдельно, с причиной."""

    def setUp(self):
        self.fake = FakeCalendar()
        self.worker = Worker(Database(os.path.join(tempfile.mkdtemp(), "meet.db")), lambda: self.fake)

    @staticmethod
    def _ev(subject, day, start, end, people, fb="Busy", **kw):
        tz = local_tz()
        at = lambda hm: datetime.combine(day, datetime.strptime(hm, "%H:%M").time(), tz).isoformat()
        e = {"id": subject, "subject": subject, "start": at(start), "end": at(end), "all_day": False, "cancelled": False,
             "free_busy": fb, "my_response": "Accept", "is_meeting": people != 0, "people_count": people,
             "organizer": "boss@sigma.example.ru", "organizer_name": "Начальник", "recurring": False, "location": ""}
        e.update(kw)
        return e

    def test_rules_of_the_count(self):
        tz = local_tz()
        mon = datetime.now(tz).date() + timedelta(days=28)
        mon -= timedelta(days=mon.weekday())
        tue = mon + timedelta(days=1)
        legacy = self._ev("Старый кэш", mon, "16:30", "17:00", 0)
        del legacy["people_count"]  # встреча из кэша до подсчёта участников: решает is_meeting
        legacy["is_meeting"] = False
        events = [
            self._ev("Синк", mon, "10:00", "11:00", 2),
            self._ev("1:1", mon, "11:00", "11:30", 1),             # встык с «Синком»
            self._ev("Разбор", mon, "11:15", "11:45", 3),          # пересекается с «1:1»
            self._ev("Обед", mon, "13:00", "14:00", 0, fb="Free"),  # я один и «Свободен» — перерыв, не фокус
            self._ev("Отчёт", mon, "15:00", "16:00", 0),           # я один, «Занят» — это и есть фокус
            legacy,
            dict(self._ev("Отпуск", tue, "00:00", "00:00", 0, fb="OOF"), all_day=True,
                 end=datetime.combine(tue + timedelta(days=1), datetime.min.time(), tz).isoformat()),
        ]
        wh = workhours.from_settings({"work_days": [0, 1, 2, 3, 4], "work_start": "09:00", "work_end": "18:00"},
                                     int(datetime.now(tz).utcoffset().total_seconds() // 60))
        start = datetime.combine(mon, datetime.min.time(), tz)
        res = stats.summarize(events, start, start + timedelta(days=2), wh, datetime.now(tz))
        t = res["totals"]
        self.assertEqual([m["subject"] for m in res["meetings"]], ["Синк", "1:1", "Разбор"])
        self.assertEqual((t["count"], t["minutes"], t["back_to_back"], t["overlaps"]), (3, 120, 1, 1))
        self.assertEqual(t["work_minutes"], 540)  # вторник — отпуск на весь день
        self.assertEqual(t["focus_minutes"], 60 + 75 + 240)  # 9–10, 11:45–13:00, 14–18 (свой блок «Отчёт» не мешает)
        reasons = {x["reason"]: x["count"] for x in res["excluded"]}
        self.assertEqual(reasons, {"solo": 3, "all_day": 1})
        self.assertEqual({p["key"]: p["count"] for p in res["sizes"]}, {"1:1": 1, "3–5": 2})
        self.assertEqual([d["date"] for d in res["days"]], [mon.isoformat(), tue.isoformat()])
        self.assertTrue(res["days"][1]["off"])

    def test_week_without_solo_records(self):
        tz = local_tz()
        anchor = datetime.now(tz).date() + timedelta(days=21)  # дальше приглашений тестового календаря
        mon = anchor - timedelta(days=anchor.weekday())
        block = datetime.combine(mon + timedelta(days=1), datetime.strptime("09:00", "%H:%M").time(), tz)
        self.worker.create_meeting("Работа над отчётом", block, block + timedelta(hours=1), [])
        d = self.worker.stats("week", anchor)
        subjects = [m["subject"] for m in d["meetings"]]
        self.assertNotIn("Обед", subjects)
        self.assertNotIn("Работа над отчётом", subjects)
        solo = next(x for x in d["excluded"] if x["reason"] == "solo")
        self.assertEqual({e["subject"] for e in solo["examples"]}, {"Обед", "Работа над отчётом"})
        self.assertIn("Встреча лидеров", subjects)  # общебанковское от другого организатора — встреча, не личная запись
        t = d["totals"]
        self.assertEqual(t["count"], len(d["meetings"]))
        self.assertEqual(t["minutes"], sum(m["minutes"] for m in d["meetings"]))
        self.assertEqual(t["minutes"], sum(c["minutes"] for c in d["categories"]))
        self.assertEqual((d["start"], d["end"]), (mon.isoformat(), (mon + timedelta(days=6)).isoformat()))
        self.assertEqual(len(d["trend"]), stats.TREND_WEEKS)
        self.assertTrue(d["trend"][-1]["in_period"])
        self.assertEqual(d["trend"][-1]["minutes"], t["minutes"])
        self.assertNotIn(ME, [o["email"] for o in d["organizers"]])
        month = self.worker.stats("month", anchor)
        self.assertEqual(month["start"], anchor.replace(day=1).isoformat())
        self.assertGreater(month["totals"]["count"], t["count"])


class StatsApi(unittest.TestCase):
    setUpClass = classmethod(Api.setUpClass.__func__)
    tearDownClass = classmethod(Api.tearDownClass.__func__)
    call = Api.call

    def test_stats_endpoint(self):
        status, d, _ = self.call("GET", "/api/stats?period=week")
        self.assertEqual(status, 200, d)
        self.assertNotIn("Обед", [m["subject"] for m in d["meetings"]])
        self.assertEqual(d["period"], "week")
        self.assertIn("totals", d["prev"])
        self.assertEqual(self.call("GET", "/api/stats?period=month&date=2026-02-10")[1]["end"], "2026-02-28")
        self.assertEqual(self.call("GET", "/api/stats?period=year")[0], 400)
        self.assertEqual(self.call("GET", "/api/stats?date=10.02.2026")[0], 400)


class DraftTime(unittest.TestCase):
    """«Поставь в 14:00»: если время занято, ассистент пишет, у кого и чем, а не молча сдвигает встречу."""
    setUpClass = classmethod(Api.setUpClass.__func__)
    tearDownClass = classmethod(Api.tearDownClass.__func__)
    call = Api.call
    SIDOROV = {"email": "sidorov.mk@sigma.example.ru", "name": "Сидоров Максим", "label": "/Сидоров"}
    WEEKDAY = ("в понедельник", "во вторник", "в среду", "в четверг", "в пятницу")

    def test_parse_typos_time_and_description(self):
        from meetbot.assistant import _schedule_query
        from meetbot.slots import local_tz
        now = datetime(2026, 12, 8, 17, 40, tzinfo=local_tz())
        q = _schedule_query("Прошу поставь встречу на зватра в 14:00 название тест описание привет и добавь Рагулина", now)
        self.assertEqual((q["from"].day, q["from"].hour, q["exact"], q["topic"], q["body"]), (9, 14, True, "Тест", "привет"))
        q = _schedule_query("поставь на завтра на 15 минут с Петровой", now)  # «на 15» — длительность, не 15:00
        self.assertEqual((q["duration"], q["from"].hour, q["requested"]), (15, 0, None))
        q = _schedule_query("встреча послезвтра в 10 часов, повестка: пройтись по задачам", now)
        self.assertEqual((q["duration"], q["from"].day, q["from"].hour, q["body"]), (30, 10, 10, "пройтись по задачам"))
        q = _schedule_query("поставь в 14:00 с Петровой", now)  # сегодня 14:00 уже прошло
        self.assertEqual((q["from"].day, q["from"].hour), (9, 14))
        self.assertIsNone(_schedule_query("поставь завтра после обеда с Петровой", now)["requested"])
        self.assertIsNone(_schedule_query("отклони завтрак", now)["requested"])

    def busy_event(self):
        """Моя встреча в один из ближайших будних дней (не сегодня), с ровного получаса."""
        tz = local_tz()
        today = datetime.now(tz).date()
        start = datetime.combine(today + timedelta(days=1), datetime.min.time(), tz)
        events = self.call("GET", "/api/events?start={}&end={}".format(
            urllib.request.quote(start.isoformat()), urllib.request.quote((start + timedelta(days=6)).isoformat())))[1]["events"]
        for e in events:
            s = parse_iso(e["start"]).astimezone(tz)
            if (not e.get("all_day") and not e.get("cancelled") and e.get("free_busy") == "Busy"
                    and e.get("my_response") != "Decline" and s.weekday() < 5 and s.minute in (0, 30)
                    and 9 <= s.hour < 17 and (s.date() - today).days < 7):
                return e, s
        self.skipTest("в тестовом календаре нет подходящей встречи")

    def test_busy_time_is_explained(self):
        ev, s = self.busy_event()
        text = "поставь встречу {} в {} на 30 минут с /Сидоров".format(self.WEEKDAY[s.weekday()], s.strftime("%H:%M"))
        status, data, _ = self.call("POST", "/api/assistant/chat", {"text": text, "mentions": [self.SIDOROV]})
        self.assertEqual(status, 200, data)
        reply = data["reply"]
        self.assertEqual(reply["kind"], "draft", reply["text"])
        self.assertTrue(reply["text"].startswith("В {} не получится: у вас «{}»".format(s.strftime("%H:%M"), ev["subject"])),
                        reply["text"])
        self.assertIn("Ближайшее общее окно — ", reply["text"])
        self.assertNotEqual(parse_iso(reply["payload"]["slots"][0]["start"]), s)

    def test_description_goes_into_meeting(self):
        ev, s = self.busy_event()
        text = "поставь встречу {} после {} название тест описание привет и добавь /Сидоров".format(
            self.WEEKDAY[s.weekday()], s.strftime("%H:%M"))
        status, data, _ = self.call("POST", "/api/assistant/chat", {"text": text, "mentions": [self.SIDOROV]})
        self.assertEqual(status, 200, data)
        reply = data["reply"]
        self.assertEqual((reply["kind"], reply["payload"]["subject"], reply["payload"]["body"]), ("draft", "Тест", "привет"))
        self.assertIn("нет общего окна", reply["text"])
        status, done, _ = self.call("POST", "/api/assistant/commit", {"message_id": reply["id"], "slot_index": 0})
        self.assertEqual(status, 200, done)
        made = next(e for e in self.fake._created if e["id"] == done["event"]["id"])
        self.assertTrue(made["_body"].startswith("привет"), made["_body"])
        self.call("DELETE", "/api/event?id=" + urllib.request.quote(done["event"]["id"]))


class ChatReplies(unittest.TestCase):
    """«Отклони …» в чате: карточка с подтверждением, ответы уходят только после «Отправить»."""
    setUpClass = classmethod(Api.setUpClass.__func__)
    tearDownClass = classmethod(Api.tearDownClass.__func__)
    call = Api.call

    def chat(self, text, mentions=()):
        status, data, _ = self.call("POST", "/api/assistant/chat", {"text": text, "mentions": list(mentions)})
        self.assertEqual(status, 200)
        return data["reply"]

    def open_invite(self, word):
        status, data, _ = self.call("GET", "/api/invites")
        return next(i for i in data["invites"] if i["status"] != "done" and word in i["subject"])

    def test_decline_by_subject_and_commit(self):
        inv = self.open_invite("Завтрак")
        reply = self.chat("отклони завтрак с комментарием: в это время у меня обучение")
        self.assertEqual(reply["kind"], "respond")
        items = reply["payload"]["items"]
        self.assertEqual([(it["subject"], it["choice"], it["selected"]) for it in items],
                         [(inv["subject"], "decline", True)])
        self.assertEqual(items[0]["message"], "В это время у меня обучение")
        self.assertEqual(self.open_invite("Завтрак")["status"], inv["status"])  # без подтверждения ничего не ушло
        status, data, _ = self.call("POST", "/api/assistant/respond", {"message_id": reply["id"], "items": [{"index": 0}]})
        self.assertEqual(status, 200)
        self.assertTrue(data["message"]["payload"]["committed"])
        self.assertTrue(data["message"]["payload"]["items"][0]["done"])
        status, done, _ = self.call("GET", "/api/invites/{}".format(inv["id"]))
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["answered"]["answer"], "decline")
        self.assertEqual(done["answered"]["message"], "В это время у меня обучение")
        # повторное подтверждение ничего не отправляет второй раз
        status, again, _ = self.call("POST", "/api/assistant/respond", {"message_id": reply["id"], "items": [{"index": 0}]})
        self.assertEqual((status, again["message"]["id"]), (200, reply["id"]))

    def test_rules_card_and_choice_override(self):
        reply = self.chat("ответь на приглашения по правилам категорий")
        self.assertEqual(reply["kind"], "respond")
        items = reply["payload"]["items"]
        self.assertTrue(items and all(it["selected"] for it in items))
        self.assertTrue(all(it["note"] for it in items))  # почему: «Инциденты: время свободно — принять»
        idx = next(i for i, it in enumerate(items) if "Разбор инцидента" in it["subject"])
        status, data, _ = self.call("POST", "/api/assistant/respond",
                                    {"message_id": reply["id"], "items": [{"index": idx, "choice": "accept_silent"}]})
        self.assertEqual(status, 200)
        it = data["message"]["payload"]["items"][idx]
        self.assertTrue(it["done"])
        self.assertEqual(it["choice"], "accept_silent")
        inv = next(i for i in self.call("GET", "/api/invites")[1]["invites"] if i["id"] == items[idx]["invite_id"])
        self.assertEqual((inv["answered"]["answer"], inv["answered"]["sent"]), ("accept", False))

    def test_vague_request_marks_nothing_and_bad_input(self):
        open_invites = [i for i in self.call("GET", "/api/invites")[1]["invites"]
                        if i["status"] != "done" and i["kind"] == "request"]
        reply = self.chat("отклони встречу")
        self.assertEqual(reply["kind"], "respond")
        items = reply["payload"]["items"]
        self.assertTrue(all(it["kind"] == "invite" for it in items))
        # без подробностей: одно приглашение — отмечено, несколько — ничего не отмечено, выбирает человек
        self.assertEqual([it["selected"] for it in items], [len(open_invites) == 1] * len(items))
        self.assertEqual(self.call("POST", "/api/assistant/respond", {"message_id": reply["id"], "items": []})[0], 400)
        self.assertEqual(self.call("POST", "/api/assistant/respond",
                                   {"message_id": reply["id"], "items": [{"index": 99}]})[0], 400)
        self.assertEqual(self.call("POST", "/api/assistant/respond",
                                   {"message_id": reply["id"], "items": [{"index": 0, "choice": "zzz"}]})[0], 400)
        self.assertEqual(self.call("POST", "/api/assistant/respond", {"message_id": 999999, "items": [{"index": 0}]})[0], 404)
        nothing = self.chat("отклони «Совещание, которого нет»")
        self.assertEqual(nothing["kind"], "text")

    def test_decline_calendar_meeting_not_from_mail(self):
        reply = self.chat("откажись от архитектурного комитета в четверг")
        items = reply["payload"]["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual((items[0]["kind"], items[0]["choice"]), ("event", "decline"))
        status, data, _ = self.call("POST", "/api/assistant/respond", {"message_id": reply["id"], "items": [{"index": 0}]})
        self.assertEqual(status, 200)
        self.assertTrue(data["message"]["payload"]["items"][0]["done"])

    def test_stale_card_does_not_answer_twice(self):
        rules = self.chat("ответь на приглашения по правилам категорий")
        idx = next(i for i, it in enumerate(rules["payload"]["items"]) if "Демо" in it["subject"])
        one = self.chat("отклони демо")
        self.assertEqual(self.call("POST", "/api/assistant/respond", {"message_id": one["id"], "items": [{"index": 0}]})[0], 200)
        status, data, _ = self.call("POST", "/api/assistant/respond",
                                    {"message_id": rules["id"], "items": [{"index": idx}]})
        self.assertEqual(status, 200)
        it = data["message"]["payload"]["items"][idx]
        self.assertFalse(it["done"])
        self.assertIn("Уже отвечено: отклонено", it["error"])
        inv = next(i for i in self.call("GET", "/api/invites")[1]["invites"] if i["id"] == it["invite_id"])
        self.assertEqual(inv["answered"]["answer"], "decline")

    def test_phrases(self):
        from meetbot import replies
        from meetbot.slots import local_tz
        now = datetime(2026, 12, 8, 10, 0, tzinfo=local_tz())
        self.assertIsNone(replies._dates("отклони завтрак", now))
        self.assertEqual(replies._dates("отклони завтрашний синк", now), {now.date() + timedelta(days=1)})
        self.assertEqual(replies._answer("отклони и предложи другое время"), ("propose", True))
        self.assertEqual(replies._answer("прими без ответа"), ("accept", False))
        self.assertEqual(replies._answer("отклони по правилам категорий")[0], "rules")
        self.assertEqual(replies._comment("отклони синк, напиши что я в отпуске"), ("отклони синк, ", "Я в отпуске"))
        self.assertTrue(replies.wants("Отклони созвон с Петровой"))
        self.assertFalse(replies.wants("Поставь созвон с Петровой"))
