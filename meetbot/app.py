"""HTTP API календаря. Контракт — openapi.yaml в корне репозитория.

Сервис слушает только loopback. Фронт может работать с другого порта localhost (dev-сервер):
для него открыт CORS только на адреса http://localhost:* и http://127.0.0.1:*.
Если рядом лежит собранный фронт (каталог web/), он отдаётся с корня.
"""
from __future__ import annotations

import json
import mimetypes
import os
import re
import urllib.parse
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler
from typing import Callable, Dict, List, Optional, Tuple

from . import assistant as assistant_mod, categories as cats_mod, stats as stats_mod
from .db import DEFAULT_SETTINGS, SECRET_SETTINGS
from .exchange import CalendarError, NotFound
from .gigacode import normalize_base
from .llm import LLMError
from .slots import local_tz, parse_iso
from .worker import EMAIL_RE, Worker, hint_for

MAX_BODY = 1024 * 1024
LOCAL_ORIGIN_RE = re.compile(r"^http://(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$")
WORK_HOURS_SOURCES = ("outlook", "settings")
TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
WEB_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "web")

ROUTES: List[Tuple[str, "re.Pattern", Callable]] = []


def route(method: str, pattern: str):
    rx = re.compile("^" + re.sub(r"\{(\w+)\}", r"(?P<\1>[^/]+)", pattern) + "$")

    def deco(fn):
        ROUTES.append((method, rx, fn))
        return fn
    return deco


class ApiError(Exception):
    def __init__(self, status: int, message: str, code: str = "bad_request", hint: Optional[str] = None):
        super().__init__(message)
        self.status, self.code, self.hint = status, code, hint


class Handler(BaseHTTPRequestHandler):
    worker: Worker = None  # задаёт __main__
    quiet = True

    def log_message(self, fmt, *args):
        if not self.quiet:
            super().log_message(fmt, *args)

    # --- ответы ------------------------------------------------------------------
    def _cors(self):
        origin = self.headers.get("Origin") or ""
        if LOCAL_ORIGIN_RE.match(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _send(self, status: int, body: bytes, ctype: str):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, status: int = 200):
        self._send(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    # --- запрос ------------------------------------------------------------------
    def _check_host(self):
        """Защита от DNS rebinding: только Host вида localhost:порт."""
        host = (self.headers.get("Host") or "").lower()
        port = self.server.server_port
        if host not in {"{}:{}".format(h, port) for h in ("127.0.0.1", "localhost", "[::1]")}:
            raise ApiError(403, "Сервис принимает запросы только на localhost", "forbidden_host")
        origin = self.headers.get("Origin")
        if origin and not LOCAL_ORIGIN_RE.match(origin):
            raise ApiError(403, "Запрос с чужой страницы отклонён", "forbidden_origin")

    def body(self) -> dict:
        length = self.headers.get("Content-Length") or "0"
        if not length.isdigit() or int(length) > MAX_BODY:
            raise ApiError(413, "Слишком большой запрос", "payload_too_large")
        raw = self.rfile.read(int(length))
        if raw and self.headers.get_content_type() != "application/json":
            raise ApiError(415, "Ожидается application/json", "unsupported_media_type")
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            raise ApiError(400, "Некорректный JSON", "invalid_json")
        if not isinstance(data, dict):
            raise ApiError(400, "Ожидается JSON-объект", "invalid_json")
        return data

    def query(self) -> Dict[str, str]:
        return {k: v[-1] for k, v in urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).items()}

    def period(self, q: Dict[str, str], default_days: int = 7) -> Tuple[datetime, datetime]:
        try:
            start = parse_iso(q["start"]) if q.get("start") else _today_start()
            end = parse_iso(q["end"]) if q.get("end") else start + timedelta(days=default_days)
        except ValueError:
            raise ApiError(400, "start и end — время в ISO 8601", "invalid_period")
        return start, end

    # --- маршрутизация -----------------------------------------------------------
    def do_OPTIONS(self):
        self._send(204, b"", "text/plain")

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_PUT(self):
        self._dispatch("PUT")

    def do_PATCH(self):
        self._dispatch("PATCH")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def _dispatch(self, method: str):
        path = urllib.parse.urlsplit(self.path).path
        try:
            self._check_host()
            if method == "GET" and not path.startswith("/api/"):
                return self._static(path)
            for m, rx, fn in ROUTES:
                match = rx.match(path)
                if m == method and match:
                    return fn(self, **match.groupdict())
            raise ApiError(404, "Нет маршрута {} {}".format(method, path), "not_found")
        except ApiError as e:
            err = {"message": str(e), "code": e.code}
            if e.hint:
                err["hint"] = e.hint
            self._json({"error": err}, e.status)
        except NotFound as e:
            self._json({"error": {"message": str(e), "code": "not_found"}}, 404)
        except CalendarError as e:
            self._json({"error": {"message": str(e), "code": "exchange_error",
                                  "hint": hint_for("exchange", str(e))}}, 502)
        except LLMError as e:
            self._json({"error": {"message": str(e), "code": "llm_error", "hint": hint_for("llm", str(e))}}, 502)
        except ValueError as e:
            self._json({"error": {"message": str(e), "code": "invalid_request"}}, 400)
        except KeyError:
            self._json({"error": {"message": "Не найдено", "code": "not_found"}}, 404)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _static(self, path: str):
        if not os.path.isdir(WEB_DIR):
            return self._json({"service": "meetbot", "api": "/api", "docs": "/openapi.yaml"}) if path == "/" \
                else self._openapi() if path == "/openapi.yaml" else self._json(
                    {"error": {"message": "Не найдено", "code": "not_found"}}, 404)
        if path == "/openapi.yaml":
            return self._openapi()
        rel = os.path.normpath(urllib.parse.unquote(path).lstrip("/")) or "index.html"
        full = os.path.join(WEB_DIR, rel)
        if rel.startswith("..") or not os.path.isfile(full):
            full = os.path.join(WEB_DIR, "index.html")  # SPA: неизвестные пути отдают приложение
        with open(full, "rb") as f:
            self._send(200, f.read(), mimetypes.guess_type(full)[0] or "application/octet-stream")

    def _openapi(self):
        path = os.path.join(os.path.dirname(WEB_DIR), "openapi.yaml")
        with open(path, "rb") as f:
            self._send(200, f.read(), "application/yaml; charset=utf-8")

    # --- состояние и настройки -------------------------------------------------
    @route("GET", "/api/health")
    def health(self):
        self._json(self.worker.health())

    @route("GET", "/api/settings")
    def get_settings(self):
        self._json(public_settings(self.worker.db.settings()))

    @route("PUT", "/api/settings")
    def put_settings(self):
        old = self.worker.db.settings()
        values = clean_settings(self.body(), old)
        self.worker.db.save_settings(values)
        if any(values.get(k, old[k]) != old[k] for k in ("ews_server", "ews_email", "ca_bundle")):
            self.worker.reset_source()
        if any(values.get(k, old[k]) != old[k] for k in ("llm_base", "llm_login", "llm_ca_file", "ca_bundle")):
            self.worker.sync_gigacode()
        self.worker._llm_cache = (0.0, None)
        self.worker._my_hours = (0.0, None)
        self._json(public_settings(self.worker.db.settings()))

    @route("POST", "/api/settings/test")
    def test_exchange(self):
        self.worker.reset_source()
        self._json({"ok": True, "message": self.worker._call(lambda src: src.test())})

    @route("GET", "/api/me")
    def me(self):
        self._json({"email": self.worker._call(lambda src: src.me()), "name": self.worker.my_name(),
                    "fake": self.worker.fake, "working_hours": self.worker.my_hours()})

    # --- свой календарь ----------------------------------------------------------
    @route("GET", "/api/events")
    def events(self):
        start, end = self.period(self.query())
        self._json({"start": _iso(start), "end": _iso(end), "events": self.worker.events(start, end)})

    @route("GET", "/api/stats")
    def stats(self):
        q = self.query()
        period = q.get("period") or "week"
        if period not in stats_mod.PERIODS:
            raise ApiError(400, "period: " + ", ".join(stats_mod.PERIODS), "invalid_period")
        try:
            anchor = date.fromisoformat(q["date"]) if q.get("date") else datetime.now(local_tz()).date()
        except ValueError:
            raise ApiError(400, "date — день в формате ГГГГ-ММ-ДД", "invalid_period")
        self._json(self.worker.stats(period, anchor))

    @route("GET", "/api/events/search")
    def search_events(self):
        q = self.query()
        try:
            start = parse_iso(q["start"]) if q.get("start") else None
            end = parse_iso(q["end"]) if q.get("end") else None
        except ValueError:
            raise ApiError(400, "start и end — время в ISO 8601", "invalid_period")
        self._json({"events": self.worker.search_events(q.get("q") or "", start, end)})

    @route("GET", "/api/event")
    def event(self):
        event_id = self.query().get("id")
        if not event_id:
            raise ApiError(400, "Нужен параметр id", "missing_id")
        self._json(self.worker.event(event_id, self.query().get("remote") != "0"))

    @route("PATCH", "/api/event")
    def patch_event(self):
        b = self.body()
        event_id = str(b.get("id") or self.query().get("id") or "")
        if not event_id:
            raise ApiError(400, "Нужен параметр id", "missing_id")
        self._json(self.worker.update_event(event_id, b))

    @route("DELETE", "/api/event")
    def delete_event(self):
        q = self.query()
        event_id = q.get("id") or ""
        if not event_id:
            raise ApiError(400, "Нужен параметр id", "missing_id")
        self._json(self.worker.delete_event(event_id, scope=q.get("scope") or "occurrence",
                                            message=q.get("message") or ""))

    @route("POST", "/api/event/respond")
    def respond_event(self):
        b = self.body()
        event_id = str(b.get("id") or "")
        if not event_id:
            raise ApiError(400, "Нужен id встречи", "missing_id")
        try:
            ps = parse_iso(b["proposed_start"]) if b.get("proposed_start") else None
            pe = parse_iso(b["proposed_end"]) if b.get("proposed_end") else None
        except (TypeError, ValueError):
            raise ApiError(400, "proposed_start и proposed_end — время ISO", "invalid_request")
        if "send" in b and not isinstance(b["send"], bool):
            raise ApiError(400, "send — true или false", "invalid_request")
        self._json(self.worker.respond_event(
            event_id, str(b.get("answer") or ""), str(b.get("message") or ""), ps, pe,
            send=b.get("send", True), scope=str(b.get("scope") or "occurrence")))

    @route("GET", "/api/attachment")
    def attachment(self):
        q = self.query()
        found = self.worker.attachment(q.get("event_id") or "", q.get("attachment_id") or "")
        if not found:
            raise ApiError(404, "Вложение не найдено", "not_found")
        data, name, ctype = found
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + urllib.parse.quote(name))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    @route("GET", "/api/people")
    def people(self):
        """Подсказки людей: сначала мои контакты (source=contacts), потом адресная книга Outlook."""
        self._json({"people": self.worker.search_people(self.query().get("q") or "")})

    @route("GET", "/api/contacts")
    def contacts(self):
        self._json({"contacts": self.worker.db.contacts_search(self.query().get("q") or "", 200)})

    @route("POST", "/api/contacts")
    def contact_add(self):
        b = self.body()
        email = str(b.get("email") or "").strip()
        if not EMAIL_RE.match(email):
            raise ApiError(400, "Неверный адрес: {}".format(email or "(пусто)"), "invalid_request")
        self.worker.db.contacts_upsert([{"email": email, "name": str(b.get("name") or "")}], "manual")
        self._json({"contacts": self.worker.db.contacts_search(email, 1)})

    @route("DELETE", "/api/contacts")
    def contact_delete(self):
        email = (self.query().get("email") or "").strip()
        if not email:
            raise ApiError(400, "Нужен email", "invalid_request")
        self._json({"deleted": self.worker.db.contact_delete(email)})

    @route("GET", "/api/photo")
    def photo(self):
        email = self.query().get("email") or ""
        found = self.worker.photo(email)
        if not found:  # 204, а не 404: браузер не пишет ошибку в консоль, картинка просто не грузится
            self.send_response(204)
            self.send_header("Cache-Control", "private, max-age=86400")
            self._cors()
            self.end_headers()
            return
        data, ctype = found
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, max-age=86400")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; sandbox")
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    # --- категории -----------------------------------------------------------------
    @route("GET", "/api/categories")
    def categories(self):
        self._json({"categories": self.worker.categories()})

    @route("PUT", "/api/categories")
    def put_categories(self):
        self._json({"categories": self.worker.save_categories(self.body().get("categories"))})

    @route("POST", "/api/categories/preview")
    def categories_preview(self):
        """Черновик категорий → какие встречи в каждую попадут и сколько находит каждое правило."""
        b = self.body()
        days = b.get("days", 14)
        if type(days) is not int:
            raise ValueError("days — целое число")
        if not isinstance(b.get("categories"), list):
            raise ValueError("categories — список")
        self._json(dict(self.worker.category_preview(b["categories"], days),
                        variables=[{"name": n, "title": t} for n, t in cats_mod.VARIABLES]))

    @route("POST", "/api/categories/test")
    def categories_test(self):
        """Черновик категорий на одной встрече: куда попадёт и что ответит ассистент. Ничего не отправляет."""
        b = self.body()
        if not isinstance(b.get("categories"), list):
            raise ValueError("categories — список")
        invite_id, event_id = b.get("invite_id"), b.get("event_id")
        if invite_id is not None and (type(invite_id) is not int or invite_id < 1):
            raise ValueError("invite_id — номер приглашения")
        if event_id is not None and (not isinstance(event_id, str) or not event_id.strip()):
            raise ValueError("event_id — строка")
        if not isinstance(b.get("llm", False), bool):
            raise ValueError("llm — true или false")
        self._json(self.worker.category_test(b["categories"], invite_id, event_id, b.get("llm", False)))

    @route("POST", "/api/invites/triage")
    def triage_all(self):
        self._json(self.worker.triage_all())

    # --- приглашения -------------------------------------------------------------
    @route("GET", "/api/invites")
    def invites(self):
        q = self.query()
        self._json({"invites": self.worker.invites(q.get("status") or None, q.get("kind") or None)})

    @route("GET", "/api/invites/{iid}")
    def invite(self, iid):
        if not iid.isdigit():
            raise ApiError(404, "Приглашение не найдено", "not_found")
        self._json(self.worker.invite(int(iid)))

    @route("POST", "/api/invites/{iid}/status")
    def invite_status(self, iid):
        status = self.body().get("status")
        if not iid.isdigit() or not self.worker.db.set_invite_status(int(iid), str(status)):
            raise ApiError(404, "Приглашение не найдено", "not_found")
        self._json(self.worker.db.invite(int(iid)))

    @route("POST", "/api/invites/{iid}/respond")
    def invite_respond(self, iid):
        if not iid.isdigit():
            raise ApiError(404, "Приглашение не найдено", "not_found")
        b = self.body()
        try:
            ps = parse_iso(b["proposed_start"]) if b.get("proposed_start") else None
            pe = parse_iso(b["proposed_end"]) if b.get("proposed_end") else None
        except (TypeError, ValueError):
            raise ApiError(400, "proposed_start и proposed_end — время ISO", "invalid_request")
        if "send" in b and not isinstance(b["send"], bool):
            raise ApiError(400, "send — true или false", "invalid_request")
        self._json(self.worker.respond(int(iid), str(b.get("answer") or ""), str(b.get("message") or ""), ps, pe,
                                       send=b.get("send", True)))

    @route("POST", "/api/invites/{iid}/remove")
    def invite_remove(self, iid):
        if not iid.isdigit():
            raise ApiError(404, "Приглашение не найдено", "not_found")
        self._json(self.worker.remove_cancelled_invite(int(iid)))

    @route("POST", "/api/meetings")
    def create_meeting(self):
        b = self.body()
        try:
            start, end = parse_iso(b["start"]), parse_iso(b["end"])
        except (KeyError, TypeError, ValueError):
            raise ApiError(400, "start и end — время ISO", "invalid_request")
        attendees, optional = b.get("attendees") or [], b.get("optional") or []
        if not isinstance(attendees, list) or not isinstance(optional, list):
            raise ApiError(400, "attendees и optional — списки адресов", "invalid_request")
        reminder = b.get("reminder", 15)
        event = self.worker.create_meeting(
            str(b.get("subject") or ""), start, end, attendees, optional,
            str(b.get("room") or ""), str(b.get("location") or ""), str(b.get("body") or ""),
            online=b.get("online") is True, all_day=b.get("all_day") is True,
            free_busy=str(b.get("free_busy") or "Busy"), private=b.get("private") is True,
            reminder=reminder, categories=b.get("categories") or (), recurrence=b.get("recurrence"))
        self._json(event, 201)

    @route("POST", "/api/assistant/parse")
    def assistant_parse(self):
        b = self.body()
        self._json(self.worker.parse_command_llm(str(b.get("text") or ""), b.get("known_people") or ()))

    @route("GET", "/api/assistant/feed")
    def assistant_feed(self):
        self._json(assistant_mod.build_feed(self.worker))

    @route("POST", "/api/assistant/chat")
    def assistant_chat(self):
        b = self.body()
        raw = b.get("mentions") or []
        if not isinstance(raw, list) or len(raw) > 20:
            raise ApiError(400, "mentions — список людей (не больше 20)", "invalid_request")
        mentions = []
        for m in raw:
            email = str((m or {}).get("email") or "").strip() if isinstance(m, dict) else ""
            if not EMAIL_RE.match(email):
                raise ApiError(400, "Неверный адрес в mentions: {}".format(email or "(пусто)"), "invalid_request")
            mentions.append({"email": email, "name": str(m.get("name") or "")[:200], "label": str(m.get("label") or "")[:200]})
        with self.worker.assistant_lock:
            result = assistant_mod.handle_chat(self.worker, str(b.get("text") or ""), mentions)
        self._json(result)

    @route("POST", "/api/assistant/commit")
    def assistant_commit(self):
        b = self.body()
        try:
            mid = int(b["message_id"])
            idx = int(b.get("slot_index") or 0)
        except (KeyError, TypeError, ValueError):
            raise ApiError(400, "message_id — число", "invalid_request")
        self._json(assistant_mod.commit_draft(self.worker, mid, idx))

    @route("POST", "/api/assistant/respond")
    def assistant_respond(self):
        """Подтверждение карточки «Ответить на встречи»: items — [{index, choice}], message — общий комментарий."""
        b = self.body()
        try:
            mid = int(b["message_id"])
        except (KeyError, TypeError, ValueError):
            raise ApiError(400, "message_id — число", "invalid_request")
        items = b.get("items")
        if not isinstance(items, list) or not all(isinstance(x, dict) for x in items):
            raise ApiError(400, "items — список {index, choice}", "invalid_request")
        message = b.get("message")
        if message is not None and (not isinstance(message, str) or len(message) > 4000):
            raise ApiError(400, "message — строка до 4000 символов", "invalid_request")
        self._json(assistant_mod.commit_replies(self.worker, mid, items, message))

    @route("DELETE", "/api/assistant/chat")
    def assistant_clear(self):
        with self.worker.assistant_lock:
            self.worker.db.clear_chat()
            assistant_mod.reset_context(self.worker)
        self._json(assistant_mod.build_feed(self.worker))

    @route("POST", "/api/poll")
    def poll(self):
        added = self.worker.poll_once(force=True)
        self._json({"added": added, "error": self.worker.status["last_error"]})

    # --- люди, окна, переговорные -------------------------------------------------
    @route("GET", "/api/freebusy")
    def free_busy(self):
        q = self.query()
        start, end = self.period(q, 1)
        emails = [e for e in (q.get("emails") or "").split(",") if e.strip()]
        self._json({"start": _iso(start), "end": _iso(end), "people": self.worker.free_busy(emails, start, end)})

    @route("GET", "/api/calendars/shared")
    def shared(self):
        q = self.query()
        start, end = self.period(q)
        self._json(dict(self.worker.shared(q.get("email") or "", start, end), email=q.get("email")))

    @route("POST", "/api/slots")
    def slots(self):
        b = self.body()
        try:
            duration = int(b.get("duration") or 30)
            start_from = parse_iso(b["from"]) if b.get("from") else None
            days = int(b["days"]) if b.get("days") else None
            count = max(1, min(int(b["count"]), 20)) if b.get("count") else None
        except (TypeError, ValueError):
            raise ApiError(400, "duration, days и count — числа, from — время ISO", "invalid_request")
        attendees = b.get("attendees") or []
        if not isinstance(attendees, list):
            raise ApiError(400, "attendees — список адресов", "invalid_request")
        self._json(self.worker.find_slots(attendees, duration, start_from, days, count,
                                          b.get("include_me", True) is not False))

    @route("GET", "/api/rooms")
    def rooms(self):
        self._json({"lists": self.worker.rooms()})

    # --- модель ------------------------------------------------------------------
    @route("GET", "/api/llm/check")
    def llm_check(self):
        """Состояние GigaCode; ?reload=1 — заново прочитать каталог моделей контура."""
        self.worker._llm_cache = (0.0, None)
        self._json(self.worker.check_llm(reload=self.query().get("reload") == "1"))

    @route("POST", "/api/llm/login")
    def llm_login(self):
        """Вход в GigaCode: {base?, login?} сохраняются в настройки; ответ — состояние и ссылка для входа."""
        b = self.body()
        values = clean_settings({k: b[k] for k in ("llm_base", "llm_login") if k in b}, self.worker.db.settings())
        if values:
            self.worker.db.save_settings(values)
            self.worker.sync_gigacode()
        if not self.worker.gigacode.profile.configured:
            raise ApiError(400, "Укажите контур и логин GigaCode", "invalid_settings")
        self._json(self.worker.gigacode_login())

    # --- отладка: журнал запросов к модели и выбора категорий --------------------------
    @route("GET", "/api/debug/log")
    def debug_log(self):
        """Записи журнала, новые сверху: ?kind=llm|category, ?status=error, ?q=поиск, ?before=id, ?limit=."""
        q = self.query()
        kind, status = q.get("kind") or "", q.get("status") or ""
        if kind not in ("", "llm", "category") or status not in ("", "ok", "error"):
            raise ApiError(400, "kind — llm или category, status — ok или error", "invalid_filter")
        before = q.get("before") or ""
        limit = q.get("limit") or "100"
        if (before and not before.isdigit()) or not limit.isdigit():
            raise ApiError(400, "before и limit — числа", "invalid_filter")
        items = self.worker.db.ai_logs(kind, status, (q.get("q") or "").strip()[:200], int(before) if before else None,
                                       max(1, min(300, int(limit))))
        self._json({"items": items, "counts": self.worker.db.ai_log_counts(),
                    "enabled": bool(self.worker.db.settings().get("debug_log", True))})

    @route("GET", "/api/debug/log/{lid}")
    def debug_log_item(self, lid):
        item = self.worker.db.ai_log(int(lid)) if lid.isdigit() else None
        if item is None:
            raise ApiError(404, "Записи журнала нет — возможно, её уже вытеснили новые", "not_found")
        self._json(item)

    @route("DELETE", "/api/debug/log")
    def debug_log_clear(self):
        self.worker.db.clear_ai_log()
        self._json({"ok": True})

    @route("POST", "/api/llm/logout")
    def llm_logout(self):
        self._json(self.worker.gigacode_logout())

    @route("POST", "/api/llm/test")
    def llm_test(self):
        prompt = str(self.body().get("prompt") or "Ответь одним словом: работает?")[:2000]
        started = datetime.now(timezone.utc)
        llm = self.worker.llm(purpose="Пробный запрос из настроек")
        text = llm.complete(prompt)
        self._json({"model": llm.model or None, "response": text,
                    "elapsed_ms": int((datetime.now(timezone.utc) - started).total_seconds() * 1000)})


# --- настройки ----------------------------------------------------------------------
def public_settings(s: dict) -> dict:
    out = {k: v for k, v in s.items() if k not in SECRET_SETTINGS}
    out.update({k + "_set": bool(s[k]) for k in SECRET_SETTINGS})
    return out


# поля прежних версий (giga-proxy и gigacode-serve отдельными сервисами): старая вкладка шлёт их — молча пропускаем
LEGACY_SETTINGS = {"llm_backend", "llm_backends", "llm_proxy_url", "llm_serve_url", "llm_api_key", "llm_api_key_set"}


def clean_settings(body: dict, old: dict) -> dict:
    """Проверенные значения из формы. Неизвестные ключи — ошибка, чтобы фронт не терял поля молча."""
    unknown = set(body) - set(DEFAULT_SETTINGS) - {k + "_set" for k in SECRET_SETTINGS} - LEGACY_SETTINGS
    if unknown:
        raise ApiError(400, "Неизвестные настройки: " + ", ".join(sorted(unknown)), "unknown_settings")
    out = {}
    for key, value in body.items():
        if key not in DEFAULT_SETTINGS:
            continue
        default = DEFAULT_SETTINGS[key]
        if key in SECRET_SETTINGS and value in (None, ""):
            continue  # пустое поле секрета — оставить как было
        if isinstance(default, bool):
            if not isinstance(value, bool):
                raise ApiError(400, "{} — true или false".format(key), "invalid_settings")
        elif isinstance(default, int):
            if isinstance(value, bool) or not isinstance(value, int):
                raise ApiError(400, "{} — целое число".format(key), "invalid_settings")
        elif isinstance(default, list):
            if not isinstance(value, list) or not all(isinstance(d, int) and 0 <= d <= 6 for d in value) or not value:
                raise ApiError(400, "{} — дни недели числами 0–6 (0 — понедельник)".format(key), "invalid_settings")
            value = sorted(set(value))
        elif not isinstance(value, str):
            raise ApiError(400, "{} — строка".format(key), "invalid_settings")
        else:
            value = value.strip()
        out[key] = value
    merged = dict(old, **out)
    limits = {"poll_seconds": (5, 3600), "initial_days": (0, 60), "free_slots_count": (1, 20),
              "slot_search_days": (1, 31), "llm_timeout": (5, 1800)}
    for key, (lo, hi) in limits.items():
        if not lo <= merged[key] <= hi:
            raise ApiError(400, "{} — от {} до {}".format(key, lo, hi), "invalid_settings")
    for key in ("work_start", "work_end"):
        if not TIME_RE.match(merged[key]):
            raise ApiError(400, "{} — время ЧЧ:ММ".format(key), "invalid_settings")
    if merged["work_start"] >= merged["work_end"]:
        raise ApiError(400, "Рабочий день должен заканчиваться позже, чем начинается", "invalid_settings")
    if merged["work_hours_source"] not in WORK_HOURS_SOURCES:
        raise ApiError(400, "work_hours_source — outlook или settings", "invalid_settings")
    if merged["llm_base"]:
        try:
            normalize_base(merged["llm_base"])
        except ValueError as e:
            raise ApiError(400, str(e), "invalid_settings")
    if merged["llm_ca_file"] and not os.path.exists(os.path.expanduser(merged["llm_ca_file"])):
        raise ApiError(400, "Сертификат GigaCode не найден: {}".format(merged["llm_ca_file"]), "invalid_settings")
    if merged["llm_login"] and not re.fullmatch(r"[^\s@]+(@[^\s@]+)?", merged["llm_login"]):
        raise ApiError(400, "Логин GigaCode — например user@sigma.sbrf.ru", "invalid_settings")
    if merged["jazz_link"] and not (re.fullmatch(r"https://[^\s]+", merged["jazz_link"]) and len(merged["jazz_link"]) <= 500):
        raise ApiError(400, "Ссылка Jazz — адрес https://…, например https://jazz.sberbank.ru/sber-…", "invalid_settings")
    if merged["ews_server"] and not re.fullmatch(r"[a-zA-Z0-9.-]+", merged["ews_server"]):
        raise ApiError(400, "Сервер Exchange — только DNS-имя, без https://", "invalid_settings")
    return out


def _today_start() -> datetime:
    local = datetime.now().astimezone()
    return local.replace(hour=0, minute=0, second=0, microsecond=0)


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="seconds")
