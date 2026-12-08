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

from meetbot.app import Handler  # noqa: E402
from meetbot.db import Database  # noqa: E402
from meetbot.fake import ME, FakeCalendar  # noqa: E402
from meetbot.llm import LLMClient  # noqa: E402
from meetbot.slots import find_free_slots, parse_iso  # noqa: E402
from meetbot.worker import Worker  # noqa: E402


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
        self.assertEqual(data["llm"]["backend"], "proxy")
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
        for bad in (dict(body, subject=" "), dict(body, attendees=[ME]), dict(body, end=body["start"]),
                    dict(body, attendees=["nope"]), dict(body, start="вчера")):
            self.assertEqual(self.call("POST", "/api/meetings", bad)[0], 400, bad)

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
        status, data, _ = self.call("GET", "/api/calendars/shared?email=sidorov.mk@sigma.example.ru")
        self.assertEqual(status, 200)
        self.assertEqual(data["mode"], "busy")

    def test_settings(self):
        status, data, _ = self.call("GET", "/api/settings")
        self.assertEqual(data["llm_backend"], "proxy")
        self.assertNotIn("llm_api_key", data)
        self.assertFalse(data["llm_api_key_set"])
        status, data, _ = self.call("PUT", "/api/settings", {"llm_backend": "serve", "llm_api_key": "k",
                                                             "work_days": [4, 0, 0]})
        self.assertEqual(status, 200, data)
        self.assertEqual(data["llm_backend"], "serve")
        self.assertTrue(data["llm_api_key_set"])
        self.assertEqual(data["work_days"], [0, 4])
        self.call("PUT", "/api/settings", {"llm_backend": "proxy", "work_days": [0, 1, 2, 3, 4]})
        for bad in ({"work_start": "19:00"}, {"llm_backend": "gpt"}, {"poll_seconds": 1}, {"nope": 1},
                    {"ews_server": "https://x"}, {"polling_enabled": "yes"}):
            self.assertEqual(self.call("PUT", "/api/settings", bad)[0], 400, bad)

    def test_host_and_cors(self):
        self.assertEqual(self.call("GET", "/api/health", headers={"Host": "evil.example"})[0], 403)
        self.assertEqual(self.call("GET", "/api/health", headers={"Origin": "https://evil.example"})[0], 403)
        _, _, headers = self.call("GET", "/api/health", headers={"Origin": "http://localhost:5173"})
        self.assertEqual(headers["Access-Control-Allow-Origin"], "http://localhost:5173")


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


class LLMClientTest(unittest.TestCase):
    """Оба бэкенда модели на имитациях: giga-proxy (OpenAI) и gigacode-serve (/api/chat)."""

    def setUp(self):
        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _j(self, obj):
                body = json.dumps(obj).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                self._j({"ok": True, "state": "ready"} if self.path == "/health" else {"data": [{"id": "M1"}]})

            def do_POST(self):
                data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if self.path == "/v1/chat/completions":
                    return self._j({"choices": [{"message": {"content": "proxy:" + data["messages"][-1]["content"]}}]})
                self._j({"response": "serve:" + data["prompt"]})

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = "http://127.0.0.1:{}".format(self.srv.server_port)

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()

    def test_backends(self):
        proxy = LLMClient("proxy", proxy_url=self.url + "/v1")
        self.assertEqual(proxy.complete("hi"), "proxy:hi")
        check = proxy.check()
        self.assertTrue(check["ready"])
        self.assertEqual(check["models"], ["M1"])
        self.assertEqual(LLMClient("serve", serve_url=self.url).complete("hi"), "serve:hi")


if __name__ == "__main__":
    unittest.main()
