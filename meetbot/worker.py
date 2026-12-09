"""Фоновый опрос приглашений и операции с календарём для API."""
from __future__ import annotations

import re
import threading
import time
from datetime import date, datetime, timedelta, timezone
from typing import Callable, Dict, List, Optional, Sequence

from . import categories as cats_mod, html_view, links, stats as stats_mod, workhours
from .db import Database, now_iso
from .exchange import CalendarError
from .gigacode import GigaCode, GigaCodeError, Profile, guess_login, import_existing_login
from .llm import LLMClient
from .slots import busy_blocks, conflicts, find_free_slots, parse_iso

OVERLAP = timedelta(minutes=5)   # перекрытие ловит приглашения с поздней доставкой
BATCH = 500
LLM_CHECK_TTL = 5
MY_HOURS_TTL = 600
PHOTO_TTL = 24 * 3600
NAME_TTL = 24 * 3600
LINK_TTL = 600         # ссылка из описания встречи, у которой в месте только «Jazz»
LINK_LOOKUPS = 60      # не больше стольких описаний за один показ календаря
NAME_LOOKUPS = 40  # за один запрос не больше стольких обращений к адресной книге
LOGIN_RE = re.compile(r"[A-Za-z0-9._\\-]+")
TRIAGE_LLM_TIMEOUT = 30
GIGACODE_STATE = "gigacode"   # профиль входа в GigaCode с device_code (токен — только в памяти)
GIGACODE_IMPORTED = "gigacode_imported"   # вход с этой машины уже искали — второй раз не ищем
PEOPLE_LIMIT = 10
PHOTO_CACHE = 500
MAX_PEOPLE = 30
MAX_RANGE_DAYS = 62
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
ANSWERS = ("accept", "tentative", "decline")
FREE_BUSY_VALUES = ("Free", "Tentative", "Busy", "OOF", "WorkingElsewhere")
SCOPES = ("occurrence", "series")
ALL_DAYS = (0, 1, 2, 3, 4, 5, 6)

HINTS = {
    "exchange": [
        (r"GssError|gss_init_sec_context|gss_krb5_ccache_name|Unauthorized|\b401\b",
         "Проверьте доменную SSO-сессию (KRB5CCNAME=KCM: klist), доступность KCM и имя сервера Exchange."),
        (r"libgssapi_krb5", "Kerberos работает только на Linux-АРМ с libgssapi_krb5.so.2. На другой машине запускайте с --fake."),
        (r"CERTIFICATE_VERIFY_FAILED|certificate verify", "Не проверен сертификат сервера. Укажите корневой сертификат в настройках."),
        (r"SSLError|EOF occurred", "Защищённое соединение оборвалось. Проверьте VPN, прокси и адрес сервера."),
        (r"Name or service not known|nodename nor servname|getaddrinfo|NameResolution",
         "Имя сервера не находится. Проверьте адрес и подключение к корпоративной сети или VPN."),
        (r"timed out|Timeout|ConnectionError|Connection refused|Max retries|TransportError",
         "Сервер не отвечает. Проверьте VPN, адрес сервера и доступ к EWS."),
        (r"ErrorNonExistentMailbox|ErrorInvalidSmtpAddress|ErrorAccessDenied", "Проверьте адрес ящика и права на него."),
        (r"Throttl|ErrorServerBusy|\b429\b", "Exchange ограничивает частоту запросов. Увеличьте интервал опроса."),
    ],
    "llm": [
        (r"не настроен", "Укажите контур и логин: Настройки → GigaCode."),
        (r"Вход в GigaCode не выполнен|Подтвердите вход|Войдите", "Войдите в GigaCode: Настройки → GigaCode → «Войти в GigaCode» и подтвердите вход в браузере."),
        (r"missing required claims", "Контур не принял поля запроса токена. Обновите meetbot или сообщите разработчику."),
        (r"CERTIFICATE_VERIFY_FAILED|certificate verify|Не прочитать сертификат",
         "Не проверен сертификат GigaCode. Укажите корневой сертификат компании: Настройки → GigaCode → «Корневой сертификат»."),
        (r"недоступен|Connection refused|Errno 61|Errno 111|getaddrinfo|nodename nor servname|timed out",
         "Контур GigaCode не отвечает. Проверьте адрес контура, VPN и прокси (HTTPS_PROXY)."),
    ],
}


def hint_for(source: str, message: Optional[str]) -> Optional[str]:
    for pattern, hint in HINTS[source] if message else ():
        if re.search(pattern, message, re.IGNORECASE):
            return hint
    return None


def _invite_shape(inv: dict) -> dict:
    """Все поля приглашения на месте. Отмены из Exchange (и записи прежних версий) приходят без участников."""
    for key in ("required", "optional", "categories"):
        if not isinstance(inv.get(key), list):
            inv[key] = []
    for key, default in (("start", None), ("end", None), ("all_day", False), ("location", ""),
                         ("organizer", inv.get("sender") or ""), ("organizer_name", inv.get("sender_name") or ""),
                         ("my_response", ""), ("allow_new_time", False), ("recurring", False)):
        if inv.get(key) is None:
            inv[key] = default
    return inv


def fetch_since(watermark: Optional[str], initial_days: int) -> datetime:
    if watermark:
        return parse_iso(watermark) - OVERLAP
    return datetime.now(timezone.utc) - timedelta(days=initial_days)


class Worker:
    def __init__(self, db: Database, source_factory: Optional[Callable] = None):
        """source_factory — тестовый календарь; без него источник — Exchange из настроек."""
        self.db = db
        self._factory = source_factory
        self._source = None
        self._source_lock = threading.Lock()
        self._wake = threading.Event()
        self._llm_cache = (0.0, None)
        self.gigacode = GigaCode(Profile.from_dict(db.get_state(GIGACODE_STATE) or {}),
                                 on_profile_change=lambda p: self.db.set_state(GIGACODE_STATE, p.to_dict()))
        self.sync_gigacode()
        self._my_hours = (0.0, None)
        self._photos: Dict[str, tuple] = {}
        self._names: Dict[str, tuple] = {}
        self._body_links: Dict[str, tuple] = {}
        self._triage_lock = threading.Lock()
        self.assistant_lock = threading.RLock()
        self._refresh_lock = threading.Lock()
        self._refreshing: set = set()
        self.started_at = time.time()
        self.status: Dict[str, Optional[str]] = {"last_poll": None, "last_error": None, "last_ok": None}

    def _cached(self, key: str, fresh_s: float, stale_s: float, loader: Callable):
        """Stale-while-revalidate кэш в SQLite: мгновенный ответ из БД + тихое обновление в фоне."""
        hit = self.db.cache_get(key)
        now = time.time()
        if hit is not None:
            val, updated_at = hit
            age = now - updated_at
            if age < fresh_s:
                return val
            if age < stale_s:
                self._refresh_bg(key, loader)
                return val
        val = loader()
        self.db.cache_set(key, val)
        return val

    def _refresh_bg(self, key: str, loader: Callable) -> None:
        with self._refresh_lock:
            if key in self._refreshing:
                return
            self._refreshing.add(key)

        def _run():
            try:
                val = loader()
                self.db.cache_set(key, val)
            except Exception:  # noqa: BLE001 — фоновый сбой не ломает уже отданный кэш
                pass
            finally:
                with self._refresh_lock:
                    self._refreshing.discard(key)

        threading.Thread(target=_run, name="cache-refresh", daemon=True).start()

    def _invalidate_cache(self, *prefixes: str) -> None:
        self.db.cache_delete_prefix(*prefixes)

    @property
    def fake(self) -> bool:
        return self._factory is not None

    def start(self) -> None:
        threading.Thread(target=self._poll_loop, name="invites-poll", daemon=True).start()
        self.gigacode.start_background()

    # --- GigaCode ------------------------------------------------------------------
    def sync_gigacode(self) -> None:
        """Контур, логин и корневой сертификат из настроек → встроенный клиент GigaCode."""
        s = self.db.settings()
        ca = s["llm_ca_file"] or s["ca_bundle"]
        try:
            self.gigacode.configure(s["llm_base"], s["llm_login"], ca_file=ca)
        except ValueError:
            self.gigacode.configure("", "", ca_file=ca)
        self._llm_cache = (0.0, None)

    def autofill_gigacode_login(self) -> Optional[str]:
        """Логин GigaCode не задан — берём доменную учётку этой машины (user@sigma.sbrf.ru)."""
        if self.db.settings()["llm_login"]:
            return None
        login = guess_login()
        if login:
            self.db.save_settings({"llm_login": login})
            self.sync_gigacode()
        return login

    def import_gigacode_login(self) -> bool:
        """Первый запуск: подхватить вход giga-proxy или CLI gigacode с этой машины, чтобы не входить заново."""
        if self.db.get_state(GIGACODE_IMPORTED) or self.gigacode.profile.device_code:
            return False
        self.db.set_state(GIGACODE_IMPORTED, True)
        found = import_existing_login()
        s = self.db.settings()
        if found.get("login") and not s["llm_login"]:
            self.db.save_settings({key: found[k] for k, key in (("base", "llm_base"), ("login", "llm_login"))
                                   if found.get(k)})
            self.sync_gigacode()
        if not found.get("device_code"):
            return False
        self.gigacode.use_device_code(found["device_code"], **{k: found[k] for k in
                                      ("plugin_version", "env_name", "env_version") if k in found})
        return True

    def gigacode_login(self) -> dict:
        """«Войти»: уже есть вход — проверяем его; нет — ссылка для входа в браузере."""
        gc = self.gigacode
        if gc.profile.device_code:
            try:
                gc.token(force=True)
                gc.config(force=True)
            except GigaCodeError as e:
                if not e.needs_login:
                    return self.check_llm(fresh=True)
        if gc.status()["state"] != "ready":
            gc.start_login()
        return self.check_llm(fresh=True)

    def gigacode_logout(self) -> dict:
        self.gigacode.logout()
        return self.check_llm(fresh=True)

    def wake(self) -> None:
        self._wake.set()

    # --- источник ------------------------------------------------------------
    def configured(self, s: Optional[dict] = None) -> bool:
        s = s or self.db.settings()
        return self.fake or bool(s["ews_server"] and s["ews_email"])

    def source(self):
        with self._source_lock:
            if self._source is None:
                if self._factory:
                    self._source = self._factory()
                else:
                    s = self.db.settings()
                    if not self.configured(s):
                        raise CalendarError("Exchange не настроен: укажите сервер и адрес ящика")
                    from .exchange import ExchangeCalendar
                    self._source = ExchangeCalendar(s["ews_server"], s["ews_email"], s["ca_bundle"])
            return self._source

    def reset_source(self) -> None:
        with self._source_lock:
            if not self._factory:
                self._source = None
        self._invalidate_cache("events:", "event:", "invite_detail:", "shared:", "rooms", "my_hours:")
        self.wake()

    def _call(self, fn, *args):
        """Вызов источника с учётом ошибок: при сбое соединения источник пересоздаётся."""
        try:
            result = fn(self.source(), *args)
        except (CalendarError, ValueError):
            raise
        except Exception as e:  # noqa: BLE001
            self.db.record_service_error("exchange", "{}: {}".format(type(e).__name__, e))
            self.status["last_error"] = "{}: {}".format(type(e).__name__, e)[:500]
            self.reset_source()
            raise CalendarError("Exchange: {}".format(e)) from e
        self.db.resolve_service_errors("exchange")
        return result

    # --- опрос приглашений ---------------------------------------------------
    def _poll_loop(self) -> None:
        while True:
            s = self.db.settings()
            if s["polling_enabled"] and self.configured(s):
                self.poll_once(s)
            self._wake.wait(max(5, int(s["poll_seconds"])))
            self._wake.clear()

    def poll_once(self, s: Optional[dict] = None, force: bool = False) -> int:
        s = s or self.db.settings()
        since = fetch_since(self.db.get_state("watermark"), int(s["initial_days"]))
        self.status["last_poll"] = now_iso()
        try:
            found = self._call(lambda src: src.invites(since, BATCH))
        except CalendarError as e:
            self.status["last_error"] = str(e)[:500]
            return 0
        new_ids = [iid for iid in (self.db.add_invite(inv) for inv in found) if iid is not None]
        self._remember_people(found)
        if found:
            self.db.set_state("watermark", max(i["received_at"] for i in found))
        self.status.update(last_error=None, last_ok=now_iso())
        if new_ids or force:
            self._invalidate_cache("events:", "invite_detail:", "event:", "shared:")
        for iid in new_ids:
            try:
                self.triage(iid)
            except Exception as e:  # noqa: BLE001 — разбор не должен ронять опрос
                self.db.record_service_error("triage", "{}: {}".format(type(e).__name__, e))
        return len(new_ids)

    # --- календарь ----------------------------------------------------------------
    def events(self, start: datetime, end: datetime) -> List[dict]:
        _check_range(start, end)
        key = "events:{}:{}".format(
            start.astimezone(timezone.utc).isoformat(timespec="minutes"),
            end.astimezone(timezone.utc).isoformat(timespec="minutes"),
        )
        return self._cached(key, 60, 86400, lambda: self.links_from_bodies(
            [_with_link(e) for e in cats_mod.paint(self.categories(), self._call(lambda src: src.events(start, end)))]
        ))

    def links_from_bodies(self, events: List[dict]) -> List[dict]:
        """В месте написано «Jazz», а ссылка — только в тексте приглашения: дочитываем описания этих встреч
        (одним запросом, кэш в SQLite на сутки), чтобы кнопка Jazz была и в сетке календаря."""
        now = time.time()
        need = []
        for e in events:
            if e.get("online") or not e.get("id") or not links.mentioned(e.get("location") or ""):
                continue
            hit = self._body_links.get(e["id"]) or self.db.cache_get("link:" + e["id"])
            if hit and now - hit[1 if isinstance(hit[1], float) else 0] < 86400:
                link_val = hit[0] if isinstance(hit[1], float) else hit[1]
                self._body_links[e["id"]] = (now, link_val)
                if link_val:
                    e["online"] = link_val
                    _with_link(e)
            else:
                need.append(e)
        need = need[:LINK_LOOKUPS]
        if need:
            try:
                bodies = self._call(lambda src: src.bodies([e["id"] for e in need]))
            except (CalendarError, ValueError):
                bodies = None
            for e in need if bodies is not None else []:
                link = links.find(bodies.get(e["id"]) or "")
                self._body_links[e["id"]] = (now, link)
                self.db.cache_set("link:" + e["id"], link, now)
                _with_link(e, bodies.get(e["id"]) or "")
        if len(self._body_links) > 2000:
            self._body_links = {k: v for k, v in self._body_links.items() if now - v[0] < LINK_TTL}
        return events

    def event(self, event_id: str, remote_images: bool = True) -> dict:
        """Встреча целиком. doc — описание в том же виде, что в Outlook, для iframe srcdoc."""
        key = "event:{}:{}".format(event_id, 1 if remote_images else 0)

        def _load():
            out = dict(self._call(lambda src: src.event(event_id)))
            raw, inline = out.pop("body_html", "") or "", out.pop("inline", None) or {}
            _with_link(out, out.get("body") or "", raw)
            if raw.strip():
                out["doc"], out["blocked"] = html_view.render(raw, {k.lower(): v for k, v in inline.items()}, remote_images)
            elif (out.get("body") or "").strip():
                out["doc"], out["blocked"] = html_view.text_document(out["body"]), 0
            else:
                out["doc"], out["blocked"] = None, 0
            self.with_names(out.get("required", []) + out.get("optional", []))
            self.with_names([out], "organizer", "organizer_name")
            cats_mod.paint(self.categories(), [out])
            return out

        return self._cached(key, 120, 86400, _load)

    # --- категории ---------------------------------------------------------------
    def categories(self) -> List[dict]:
        saved = self.db.get_state("categories")
        return cats_mod.clean(saved) if isinstance(saved, list) else cats_mod.clean(cats_mod.DEFAULT_CATEGORIES)

    def save_categories(self, raw) -> List[dict]:
        cleaned = cats_mod.clean(raw)
        cats_mod.check_vars(cleaned)
        self.db.set_state("categories", cleaned)
        self._invalidate_cache("events:", "event:", "invite_detail:")
        return cleaned

    def triage(self, iid: int, allow_auto: bool = True) -> Optional[dict]:
        """Категория приглашения и решение по её правилам; в авто-режиме ответ уходит сразу."""
        with self._triage_lock:
            inv = self.db.invite(iid)
            if inv is None or inv["kind"] != "request" or not inv.get("start"):
                return inv
            cat, why, _prompt, error = self._categorize(inv, self.categories())
            if error:
                self.db.record_service_error("llm", error)
            decision = self._decide(inv, cat)[0] if cat else None
            inv = self.db.update_invite(iid, inv["status"], {
                "category": cat["name"] if cat else None, "category_color": cat["color"] if cat else None,
                "category_reason": why or None, "decision": decision})
            s = self.db.settings()
            if not (allow_auto and decision and decision["auto"] and s.get("auto_reply", True)):
                return inv
            if inv.get("answered") or inv.get("my_response") in ("Accept", "Tentative", "Decline") \
                    or parse_iso(inv["start"]) <= datetime.now(timezone.utc):
                return inv
            p = decision["proposed"]
        try:
            out = self.respond(iid, decision["answer"], decision["message"],
                               parse_iso(p["start"]) if p else None, parse_iso(p["end"]) if p else None, by="auto",
                               send=decision.get("send", True))
        except (CalendarError, ValueError) as e:
            return self.db.update_invite(iid, inv["status"], {"auto_error": str(e)[:500]})
        return out

    def _categorize(self, item: dict, cats: List[dict], use_llm: bool = True, source: str = "triage"):
        """(категория, почему, промпт для модели, ошибка модели): сначала правила, потом модель.

        Весь разбор — какие правила каждой категории подошли, что спросили у модели и что она ответила —
        уходит в журнал отладки (страница «Отладка»)."""
        started = time.time()
        cat, why = cats_mod.classify(cats, item)
        prompt = None if cat else cats_mod.llm_prompt(cats, item)
        error, raw, llm_log = "", None, None
        if prompt and use_llm:
            llm = self.llm(timeout=TRIAGE_LLM_TIMEOUT, purpose="Категория приглашения")
            try:
                raw = llm.complete(prompt)
                cat = cats_mod.parse_llm(raw, cats)
                why = "так решила модель" if cat else ""
            except Exception as e:  # noqa: BLE001 — без модели остаёмся без категории
                error = "{}: {}".format(type(e).__name__, e)
            llm_log = llm.last_log_id
        if self.db.settings().get("debug_log", True):
            try:
                self._journal_category(item, cats, cat, why, prompt, raw, error, use_llm, source, llm_log, started)
            except Exception:  # noqa: BLE001 — журнал не мешает разбору
                pass
        return cat, why, prompt, error

    def _journal_category(self, item, cats, cat, why, prompt, raw, error, use_llm, source, llm_log, started):
        steps = [{"index": i, "name": c["name"], "color": c["color"], "has_prompt": bool(c["prompt"]),
                  "prompt": c["prompt"],
                  "rules": {"outlook": c["outlook"], "organizers": c["organizers"], "words": c["words"]},
                  "hits": [{"field": f, "value": v, "text": t} for f, v, t in cats_mod.hits(c, item)]}
                 for i, c in enumerate(cats)]
        by = "rules" if cat and why != "так решила модель" else "model" if cat else "none"
        data = {"source": source,
                "item": {k: item.get(k) for k in ("subject", "organizer", "organizer_name", "start", "end",
                                                  "categories", "location")},
                "body": (item.get("body") or "")[:3000],
                "result": {"category": cat["name"] if cat else None, "color": cat["color"] if cat else None,
                           "why": why, "by": by},
                "steps": steps, "llm": {"asked": bool(prompt and use_llm), "skipped": bool(prompt and not use_llm),
                                        "no_descriptions": not prompt and not cat, "prompt": prompt,
                                        "answer": raw, "error": error or None, "log_id": llm_log}}
        purpose = "Проверка категорий" if source == "test" else "Категория приглашения"
        self.db.add_ai_log("category", purpose, "error" if error else "ok", item.get("subject") or "без темы", data,
                           int((time.time() - started) * 1000))

    def _decide(self, item: dict, cat: dict):
        """(решение по правилам категории, с чем пересекается) для приглашения или встречи."""
        start, end = parse_iso(item["start"]), parse_iso(item["end"])
        try:
            mine = self.events(start - timedelta(hours=1), end + timedelta(hours=1))
            clash = conflicts(mine, start, end, [item.get("calendar_id") or item.get("id")])
        except CalendarError:
            return None, None
        slot = self._common_slot(item, end - start) if clash and cat["when_busy"] == "propose" else None
        return cats_mod.decide(cat, bool(clash), slot, item.get("allow_new_time") is not False, item), clash

    def category_items(self, days: int = 14) -> List[dict]:
        """Встречи и приглашения на ближайшие дни — на них страница категорий показывает, что куда попадёт."""
        tz = datetime.now().astimezone().tzinfo
        start = datetime.combine(datetime.now(tz).date(), datetime.min.time(), tz)
        end = start + timedelta(days=days)
        out, linked = [], set()
        for inv in self.db.invites():
            if inv["kind"] != "request" or not inv.get("start") or not start <= parse_iso(inv["start"]) < end:
                continue
            linked.add(inv.get("calendar_id"))
            out.append({"kind": "invite", "invite_id": inv["id"], "event_id": inv.get("calendar_id"),
                        "subject": inv.get("subject") or "", "start": inv["start"], "end": inv["end"],
                        "organizer": inv.get("organizer") or "", "organizer_name": inv.get("organizer_name") or "",
                        "categories": inv.get("categories") or [], "body": inv.get("body") or "",
                        "answered": inv["status"] == "done",
                        "model_category": inv.get("category") if inv.get("category_reason") == "так решила модель" else None})
        for e in self.events(start, end):
            if e.get("cancelled") or not e.get("id") or e["id"] in linked:
                continue
            out.append({"kind": "event", "invite_id": None, "event_id": e["id"], "subject": e.get("subject") or "",
                        "start": e["start"], "end": e["end"], "organizer": e.get("organizer") or "",
                        "organizer_name": e.get("organizer_name") or "", "categories": e.get("categories") or [],
                        "body": e.get("body") or "", "answered": None, "model_category": None,
                        "all_day": bool(e.get("all_day")), "mine": e.get("my_response") == "Organizer"})
        return sorted(out, key=lambda x: x["start"])

    def category_preview(self, raw, days: int = 14) -> dict:
        """Что попадёт в каждую категорию черновика, сколько встреч находит каждое правило и подсказки."""
        if not 1 <= days <= 31:
            raise ValueError("Смотреть можно на 1–31 день вперёд")
        cats = cats_mod.loose(raw)
        items = self.category_items(days)
        rows, counts = cats_mod.explain(cats, items)
        outlook: Dict[str, int] = {}
        organizers: Dict[str, dict] = {}
        try:
            me = self._call(lambda src: src.me()).lower()
        except CalendarError:
            me = ""
        for it in items:
            for c in it["categories"]:
                outlook[c] = outlook.get(c, 0) + 1
            org = it["organizer"].lower()
            if org and org != me:
                o = organizers.setdefault(org, {"email": org, "name": it["organizer_name"], "count": 0})
                o["count"] += 1
        for r in rows:
            r.pop("body", None)
        return {"days": days, "items": rows, "counts": counts,
                "outlook": [{"value": k, "count": v} for k, v in sorted(outlook.items(), key=lambda x: (-x[1], x[0]))],
                "organizers": sorted(organizers.values(), key=lambda o: (-o["count"], o["email"]))}

    def category_test(self, raw, invite_id: Optional[int] = None, event_id: Optional[str] = None,
                      use_llm: bool = False) -> dict:
        """Проверка черновика категорий на одной встрече: куда попадёт, почему и что ответит ассистент."""
        cats = cats_mod.loose(raw)
        if invite_id is not None:
            item = self.db.invite(invite_id)
            if item is None or item["kind"] != "request" or not item.get("start"):
                raise KeyError(invite_id)
            kind = "invite"
        elif event_id:
            item = dict(self.event(event_id))
            item.setdefault("calendar_id", event_id)
            kind = "event"
        else:
            raise ValueError("Выберите встречу для проверки")
        cat, why, prompt, error = self._categorize(item, cats, use_llm, source="test")
        by = "rules" if cat and why != "так решила модель" else "model" if cat else "none"
        decision, clash = self._decide(item, cat) if cat else (None, None)
        return {"kind": kind, "subject": item.get("subject") or "", "start": item.get("start"), "end": item.get("end"),
                "organizer_name": item.get("organizer_name") or item.get("organizer") or "",
                "category": cats.index(cat) if cat else None, "why": why, "by": by, "llm_prompt": prompt,
                "llm_error": error, "busy": None if clash is None else bool(clash), "conflicts": clash or [],
                "decision": decision, "auto_reply": bool(self.db.settings().get("auto_reply", True))}

    def triage_all(self) -> dict:
        """Заново разобрать необработанные приглашения, например после правки категорий."""
        n = sent = 0
        for inv in self.db.invites():
            if inv["status"] == "done" or inv["kind"] != "request":
                continue
            out = self.triage(inv["id"]) or {}
            n += 1
            sent += 1 if (out.get("answered") or {}).get("by") == "auto" else 0
        return {"updated": n, "sent": sent}

    def _common_slot(self, inv: dict, duration: timedelta) -> Optional[dict]:
        """Ближайшее окно, когда свободны все участники; если их занятость недоступна — моё свободное окно."""
        me = self._call(lambda src: src.me()).lower()
        people = [p["email"] for p in inv.get("required", []) + inv.get("optional", [])
                  if p.get("email") and p["email"].lower() != me and not p["email"].lower().startswith("room-")]
        if inv.get("organizer") and inv["organizer"].lower() != me and inv["organizer"] not in people:
            people.append(inv["organizer"])
        start = parse_iso(inv["start"])
        minutes = max(5, min(8 * 60, int(duration.total_seconds() // 60)))
        try:
            found = self.find_slots(people[:MAX_PEOPLE - 1], minutes, start - timedelta(hours=12), count=1)["slots"]
        except (CalendarError, ValueError):
            found = []
        return found[0] if found else None

    # --- адресная книга -------------------------------------------------------------
    def _remember_people(self, invites: Sequence[dict]) -> None:
        """Организаторы и участники пришедших приглашений — в мои контакты (для подсказок «/Фамилия»)."""
        people = []
        for inv in invites:
            people += [{"email": p.get("email"), "name": p.get("name")}
                       for p in (inv.get("required") or []) + (inv.get("optional") or [])]
            if inv.get("organizer"):
                people.append({"email": inv["organizer"], "name": inv.get("organizer_name")})
        try:
            me = self._call(lambda src: src.me()).lower()
        except CalendarError:
            me = ""
        people = [p for p in people if p.get("email") and p["email"].lower() != me]
        if people:
            self.db.contacts_upsert(people, "invite")

    def search_people(self, query: str) -> List[dict]:
        query = " ".join((query or "").split())
        if len(query) < 2:
            raise ValueError("Введите хотя бы две буквы")
        if len(query) > 100:
            raise ValueError("Слишком длинный запрос")
        me = self._call(lambda src: src.me()).lower()
        if not self.db.get_state("contacts_seeded"):
            # первый поиск после обновления: в контакты — все из уже сохранённых приглашений
            self._remember_people(self.db.invites(limit=1000))
            self.db.set_state("contacts_seeded", True)
        error = None
        try:
            remote = self._call(lambda src: src.search_people(query, PEOPLE_LIMIT))
            if not remote and len(query.split()) == 1 and len(query) >= 6 and "@" not in query:
                # «/Лыковым» → адресная книга ищет по началу слова, падеж отрезаем: «Лыков»
                remote = self._call(lambda src: src.search_people(query[:-2], PEOPLE_LIMIT))
        except CalendarError as e:
            error, remote = e, []  # Exchange недоступен — подскажем хотя бы из своих контактов
        remote = [p for p in remote if p["email"].lower() != me]
        self.db.contacts_upsert(remote, "outlook")  # заодно должность и отдел для уже знакомых
        mine = [p for p in self.db.contacts_search(query, PEOPLE_LIMIT) if p["email"] != me]
        if error and not mine:
            raise error
        seen = {p["email"].lower() for p in mine}
        merged = mine + [dict(p, source="outlook") for p in remote if p["email"].lower() not in seen]
        return merged[:PEOPLE_LIMIT]

    # --- фото ----------------------------------------------------------------------
    def photo(self, email: str) -> Optional[tuple]:
        """Фото из Exchange (байты, тип) или None; постоянный кэш в SQLite на 14 дней (включая отсутствие фото)."""
        key = email.strip().lower()
        if not EMAIL_RE.match(key):
            raise ValueError("Неверный адрес: {}".format(email))
        now = time.time()
        hit = self._photos.get(key)
        if hit and now - hit[0] < PHOTO_TTL:
            return hit[1]
        db_hit = self.db.photo_get(key)
        if db_hit and now - db_hit[2] < 14 * 86400:
            val = (db_hit[0], db_hit[1]) if db_hit[0] is not None else None
            self._photos[key] = (now, val)
            return val
        try:
            found = self._call(lambda src: src.photo(key))
        except CalendarError:
            return None  # сбой связи не кэшируем
        if len(self._photos) >= PHOTO_CACHE:
            self._photos.pop(next(iter(self._photos)))
        self._photos[key] = (now, found)
        if found:
            self.db.photo_set(key, found[0], found[1])
        else:
            self.db.photo_set(key, None, "")
        return found

    # --- ФИО вместо логинов ------------------------------------------------------------
    def names(self, emails: Sequence[str], limit: int = NAME_LOOKUPS) -> Dict[str, str]:
        """ФИО из адресной книги по адресам: {адрес в нижнем регистре: ФИО}. Кэш в SQLite на 7 дней."""
        out, lookups, now = {}, 0, time.time()
        for email in emails:
            key = (email or "").strip().lower()
            if not EMAIL_RE.match(key) or key in out:
                continue
            hit = self._names.get(key)
            if hit and now - hit[0] < NAME_TTL:
                out[key] = hit[1]
                continue
            db_hit = self.db.cache_get("name:" + key)
            if db_hit and now - db_hit[1] < 7 * 86400:
                self._names[key] = (now, db_hit[0])
                out[key] = db_hit[0]
                continue
            if lookups >= limit:
                continue
            lookups += 1
            try:
                found = self._call(lambda src: src.search_people(key, 5))
            except (CalendarError, ValueError):
                continue  # сбой не кэшируем
            name = next((p["name"] for p in found if p["email"].lower() == key and not is_login(p.get("name"), key)), "")
            self._names[key] = (now, name)
            self.db.cache_set("name:" + key, name, now)
            out[key] = name
        return out

    def with_names(self, people: List[dict], email_key: str = "email", name_key: str = "name") -> List[dict]:
        """Подставляет ФИО тем, у кого вместо имени пусто, адрес или логин."""
        need = [p[email_key] for p in people if p.get(email_key) and is_login(p.get(name_key), p[email_key])]
        if need:
            found = self.names(need)
            for p in people:
                name = found.get((p.get(email_key) or "").lower())
                if name and is_login(p.get(name_key), p[email_key]):
                    p[name_key] = name
        return people

    def invites(self, status: Optional[str] = None, kind: Optional[str] = None) -> List[dict]:
        """Приглашения из базы с пересечениями в моём календаре на текущий момент."""
        items = [_with_link(_invite_shape(i), i.get("body") or "") for i in self.db.invites(status, kind)]
        self.with_names(items, "organizer", "organizer_name")
        self.with_names(items, "sender", "sender_name")
        requests = [i for i in items if i["kind"] == "request" and i.get("start")]
        if requests:
            begin = min(parse_iso(i["start"]) for i in requests) - timedelta(hours=1)
            end = min(max(parse_iso(i["end"]) for i in requests) + timedelta(hours=1), begin + timedelta(days=MAX_RANGE_DAYS))
            try:
                mine = self.events(begin, end)
            except CalendarError:
                mine = None
            for inv in requests:
                inv["conflicts"] = None if mine is None else conflicts(
                    mine, parse_iso(inv["start"]), parse_iso(inv["end"]), [inv.get("calendar_id")])
        return items

    def invite(self, iid: int) -> dict:
        """Приглашение с разбором: мои пересечения, занятость участников и свободные окна (кэш в SQLite)."""
        inv = self.db.invite(iid)
        if inv is None:
            raise KeyError(iid)
        _invite_shape(inv)
        if inv.get("status") == "new":
            self.db.set_invite_status(iid, "seen")
            inv["status"] = "seen"
        if inv["kind"] != "request" or not inv.get("start"):
            _with_link(inv, inv.get("body") or "")
            return inv

        def _analyze():
            cur = self.db.invite(iid) or inv
            _with_link(cur, cur.get("body") or "")
            self.with_names(cur.get("required", []) + cur.get("optional", []))
            self.with_names([cur], "organizer", "organizer_name")
            s = self.db.settings()
            start, end = parse_iso(cur["start"]), parse_iso(cur["end"])
            me = self._call(lambda src: src.me()).lower()
            people = [p["email"] for p in cur.get("required", []) + cur.get("optional", [])
                      if p.get("email") and p["email"].lower() != me][:MAX_PEOPLE]
            try:
                mine = self.events(start - timedelta(days=1), start + timedelta(days=int(s["slot_search_days"]) + 1))
                cur["conflicts"] = conflicts(mine, start, end, [cur.get("calendar_id")])
            except CalendarError:
                mine = None
                cur["conflicts"] = None
            try:
                fb = self._call(lambda src: src.free_busy(people, start, end)) if people else {}
            except CalendarError:
                fb = {}
            known = {p["email"].lower(): p.get("name") or "" for p in cur.get("required", []) + cur.get("optional", [])
                     if p.get("email")}
            cur["attendees_busy"] = [
                {"email": email, "name": known.get(email.lower(), ""), "error": info.get("error"),
                 "conflicts": [b for b in info.get("blocks") or [] if b.get("busy_type") not in ("Free",)
                               and parse_iso(b["start"]) < end and parse_iso(b["end"]) > start]}
                for email, info in fb.items()]
            self.with_names(cur["attendees_busy"])
            own_busy = [e for e in (mine or []) if e.get("id") != cur.get("calendar_id")]
            cur["free_slots"] = [] if (cur.get("all_day") or mine is None) else self._slots(own_busy, start, end - start, s)
            return cur

        res = dict(self._cached("invite_detail:{}".format(iid), 300, 86400, _analyze))
        res["status"] = inv["status"]
        return res

    def _slots(self, busy: List[dict], start: datetime, duration: timedelta, s: dict) -> List[dict]:
        """Мои свободные окна для переноса приглашения: моё рабочее время из Outlook или из настроек."""
        from .slots import is_busy, local_tz
        day_start = datetime.combine(start.astimezone(local_tz()).date(), datetime.min.time(), local_tz())
        begin = max(datetime.now(timezone.utc), day_start)
        days = int(s["slot_search_days"])
        blocks = [b for b in busy if is_busy(b)]
        mine = self._my_work_hours(s)
        if mine:
            blocks += workhours.off_blocks(mine, begin, begin + timedelta(days=days + 1))
            return find_free_slots(blocks, begin, duration, "00:00", "23:59", int(s["free_slots_count"]), days,
                                   ALL_DAYS)
        return find_free_slots(blocks, begin, duration, s["work_start"], s["work_end"],
                               int(s["free_slots_count"]), days, s["work_days"])

    # --- рабочее время ------------------------------------------------------------
    def _my_work_hours(self, s: dict) -> Optional[dict]:
        """Моё рабочее время из Outlook (кэш в SQLite на 6 часов) или None — тогда действуют часы из настроек."""
        if s["work_hours_source"] != "outlook":
            return None
        at, cached = self._my_hours
        if at and time.time() - at < MY_HOURS_TTL:
            return cached
        try:
            me = self._call(lambda src: src.me())
        except CalendarError:
            return None

        def _fetch():
            now = datetime.now(timezone.utc)
            info = self._call(lambda src: src.free_busy([me], now, now + timedelta(days=1))).get(me) or {}
            return info.get("working_hours")

        try:
            cached = self._cached("my_hours:" + me.lower(), 21600, 7 * 86400, _fetch)
        except CalendarError:
            cached = None
        self._my_hours = (time.time(), cached)
        return cached

    def my_hours(self) -> dict:
        """Моё рабочее время для интерфейса: откуда взято, дни и часы в моём поясе."""
        s = self.db.settings()
        mine = self._my_work_hours(s)
        if mine:
            return dict(workhours.summary(mine), source="outlook")
        offset = int(datetime.now().astimezone().utcoffset().total_seconds() // 60)
        return dict(workhours.summary(workhours.from_settings(s, offset)), source="settings",
                    outlook_missing=s["work_hours_source"] == "outlook")

    def my_work_schedule(self) -> dict:
        """Моё рабочее время целиком (дни, часы, пояс) — из Outlook или из настроек meetbot."""
        s = self.db.settings()
        mine = self._my_work_hours(s)
        if mine:
            return mine
        return workhours.from_settings(s, int(datetime.now().astimezone().utcoffset().total_seconds() // 60))

    def stats(self, period: str, anchor: date) -> dict:
        """Страница «Статистика»: встречи с другими людьми за неделю или месяц, сравнение и тренд."""
        return stats_mod.dashboard(self, period, anchor, MAX_RANGE_DAYS)

    def respond(self, iid: int, answer: str, message: str = "", proposed_start: Optional[datetime] = None,
                proposed_end: Optional[datetime] = None, by: str = "me", send: bool = True) -> dict:
        """Ответ на приглашение в Exchange; приглашение помечается обработанным.

        send=False — как «Не отправлять ответ» в Outlook: встреча принимается в моём календаре, организатор
        письма не получает (комментарий и другое время тогда не к чему приложить)."""
        inv = self.db.invite(iid)
        if inv is None:
            raise KeyError(iid)
        _invite_shape(inv)
        if inv["kind"] != "request":
            raise ValueError("Отвечать можно только на приглашение, не на отмену")
        if answer not in ANSWERS:
            raise ValueError("answer: " + ", ".join(ANSWERS))
        message = (message or "").strip()
        if len(message) > 4000:
            raise ValueError("Комментарий не длиннее 4000 символов")
        if (proposed_start is None) != (proposed_end is None):
            raise ValueError("Другое время — это и начало, и конец")
        if not send and (message or proposed_start is not None):
            raise ValueError("Без отправки ответа нельзя приложить комментарий или другое время")
        if proposed_start is not None:
            if answer == "accept":
                raise ValueError("Другое время предлагают с ответом «под вопросом» или «отклонить»")
            if inv.get("allow_new_time") is False:
                raise ValueError("Организатор запретил предлагать другое время")
            if proposed_end <= proposed_start or proposed_end - proposed_start > timedelta(days=1):
                raise ValueError("Другое время: конец позже начала, не больше суток")
        result = self._call(lambda src: src.respond(inv.get("item_id"), inv.get("calendar_id"), answer, message,
                                                    proposed_start, proposed_end, send=send))
        answered = {"answer": answer, "at": now_iso(), "message": message or None,
                    "proposed_start": proposed_start.astimezone(timezone.utc).isoformat(timespec="seconds")
                    if proposed_start else None,
                    "proposed_end": proposed_end.astimezone(timezone.utc).isoformat(timespec="seconds")
                    if proposed_end else None, "by": by, "sent": send}
        self._invalidate_cache("events:", "event:", "invite_detail:")
        return self.db.update_invite(iid, "done", {"my_response": result["my_response"], "answered": answered})

    def create_meeting(self, subject: str, start: datetime, end: datetime, attendees: Sequence[str],
                       optional: Sequence[str] = (), room: str = "", location: str = "", body: str = "",
                       online: bool = False, all_day: bool = False, free_busy: str = "Busy",
                       private: bool = False, reminder: Optional[int] = 15, categories: Sequence[str] = (),
                       recurrence: Optional[dict] = None) -> dict:
        """Новая встреча или личное событие (0 участников допускается). online — ссылка Jazz из настроек."""
        subject = (subject or "").strip()
        if not subject or len(subject) > 255:
            raise ValueError("Тема встречи — от 1 до 255 символов")
        max_span = timedelta(days=31) if all_day else timedelta(days=1)
        if end <= start or end - start > max_span:
            raise ValueError("Конец события должен быть позже начала (не больше {} дн.)".format(max_span.days))
        if not all_day and end < datetime.now(timezone.utc) - timedelta(minutes=5):
            raise ValueError("Встреча уже прошла")
        required = _emails(attendees) if attendees else []
        optional = _emails(optional) if optional else []
        room = _emails([room])[0] if room else ""
        if len(body or "") > 20000:
            raise ValueError("Текст приглашения не длиннее 20000 символов")
        if free_busy not in FREE_BUSY_VALUES:
            raise ValueError("free_busy: " + ", ".join(FREE_BUSY_VALUES))
        if reminder is not None and (not isinstance(reminder, int) or isinstance(reminder, bool) or not 0 <= reminder <= 40320):
            raise ValueError("Напоминание — целое число минут от 0 до 40320 или null")
        rec = _clean_recurrence(recurrence) if recurrence else None
        if categories and not isinstance(categories, (list, tuple)):
            raise ValueError("categories — список названий")  # строка иначе разошлась бы на буквы
        cats = [str(c).strip()[:60] for c in (categories or []) if str(c).strip()][:20]
        me = self._call(lambda src: src.me()).lower()
        required = [a for a in required if a.lower() != me]
        optional = [a for a in optional if a.lower() != me and a.lower() not in {x.lower() for x in required}]
        location = (location or "").strip()
        if online:
            link = self.db.settings()["jazz_link"]
            location = " · ".join(x for x in (location, link or "Jazz") if x)
            if link:
                body = "{}\n\nПодключиться к видеовстрече Jazz: {}".format(body or "", link).strip()
        ev = self._call(lambda src: src.create_meeting(
            subject, start, end, required, optional, room, location[:255], body or "",
            all_day=all_day, free_busy=free_busy, private=private, reminder=reminder,
            categories=cats, recurrence=rec))
        cats_mod.paint(self.categories(), [ev])
        self._invalidate_cache("events:", "event:", "invite_detail:")
        for email in required + optional:
            self.db.contact_used(email)  # с кем ставлю встречи — тот первым в подсказках
        return _with_link(ev, body or "")

    def update_event(self, event_id: str, data: dict) -> dict:
        """Редактирование существующей встречи или личного события."""
        if not event_id:
            raise ValueError("Нужен id события")
        scope = str(data.get("scope") or "occurrence")
        if scope not in SCOPES:
            raise ValueError("scope: occurrence или series")
        patch = {}
        if "subject" in data:
            subj = str(data["subject"] or "").strip()
            if not subj or len(subj) > 255:
                raise ValueError("Тема встречи — от 1 до 255 символов")
            patch["subject"] = subj
        if "start" in data or "end" in data:
            if "start" not in data or "end" not in data:
                raise ValueError("Для изменения времени передайте и start, и end")
            st, en = parse_iso(data["start"]), parse_iso(data["end"])
            max_span = timedelta(days=31) if data.get("all_day") else timedelta(days=1)
            if en <= st or en - st > max_span:
                raise ValueError("Конец события должен быть позже начала")
            patch["start"], patch["end"] = st, en
        if "all_day" in data:
            patch["all_day"] = bool(data["all_day"])
        if "location" in data:
            patch["location"] = str(data["location"] or "").strip()[:255]
        if "body" in data:
            body = str(data["body"] or "")
            if len(body) > 20000:
                raise ValueError("Текст не длиннее 20000 символов")
            patch["body"] = body
        if data.get("online") is True:
            link = self.db.settings()["jazz_link"]
            loc = patch.get("location", "")
            if link and link not in loc:
                patch["location"] = " · ".join(x for x in (loc, link) if x)[:255]
            elif not link and "jazz" not in loc.lower():
                patch["location"] = " · ".join(x for x in (loc, "Jazz") if x)[:255]
        if "attendees" in data:
            me = self._call(lambda src: src.me()).lower()
            patch["required"] = [a for a in (_emails(data["attendees"]) if data["attendees"] else []) if a.lower() != me]
        if "optional" in data:
            me = self._call(lambda src: src.me()).lower()
            patch["optional"] = [a for a in (_emails(data["optional"]) if data["optional"] else []) if a.lower() != me]
        if "room" in data:
            patch["room"] = _emails([data["room"]])[0] if data["room"] else ""
        if "free_busy" in data:
            if data["free_busy"] not in FREE_BUSY_VALUES:
                raise ValueError("free_busy: " + ", ".join(FREE_BUSY_VALUES))
            patch["free_busy"] = data["free_busy"]
        if "private" in data:
            patch["private"] = bool(data["private"])
        if "reminder" in data:
            rem = data["reminder"]
            if rem is not None and (not isinstance(rem, int) or isinstance(rem, bool) or not 0 <= rem <= 40320):
                raise ValueError("Напоминание — целое число минут или null")
            patch["reminder"] = rem
        if "categories" in data:
            patch["categories"] = [str(c).strip()[:60] for c in (data["categories"] or []) if str(c).strip()][:20]
        ev = self._call(lambda src: src.update_event(event_id, patch, scope=scope))
        cats_mod.paint(self.categories(), [ev])
        self._invalidate_cache("events:", "event:", "invite_detail:")
        return _with_link(ev, patch.get("body") or "")

    def delete_event(self, event_id: str, scope: str = "occurrence", message: str = "") -> dict:
        """Отмена или удаление встречи из календаря."""
        if not event_id:
            raise ValueError("Нужен id события")
        if scope not in SCOPES:
            raise ValueError("scope: occurrence или series")
        res = self._call(lambda src: src.delete_event(event_id, scope=scope, message=(message or "").strip()[:2000]))
        self._invalidate_cache("events:", "event:", "invite_detail:")
        return res

    def respond_event(self, event_id: str, answer: str, message: str = "", proposed_start: Optional[datetime] = None,
                      proposed_end: Optional[datetime] = None, send: bool = True, scope: str = "occurrence") -> dict:
        """Ответ на любую встречу напрямую по calendar_id (включая смену ответа или «принять без ответа»)."""
        if not event_id:
            raise ValueError("Нужен id события")
        if answer not in ANSWERS:
            raise ValueError("answer: " + ", ".join(ANSWERS))
        if scope not in SCOPES:
            raise ValueError("scope: occurrence или series")
        message = (message or "").strip()
        if len(message) > 4000:
            raise ValueError("Комментарий не длиннее 4000 символов")
        if (proposed_start is None) != (proposed_end is None):
            raise ValueError("Другое время — это и начало, и конец")
        if not send and (message or proposed_start is not None):
            raise ValueError("Без отправки ответа нельзя приложить комментарий или другое время")
        if proposed_start is not None:
            if answer == "accept":
                raise ValueError("Другое время предлагают с ответом «под вопросом» или «отклонить»")
            if proposed_end <= proposed_start or proposed_end - proposed_start > timedelta(days=1):
                raise ValueError("Другое время: конец позже начала, не больше суток")
        # если есть связанное приглашение в БД — обновим и его статус
        linked = next((i for i in self.db.invites() if i.get("calendar_id") == event_id and i.get("kind") == "request"), None)
        item_id = linked.get("item_id") if (linked and linked.get("status") != "done") else None
        result = self._call(lambda src: src.respond(item_id, event_id, answer, message, proposed_start, proposed_end,
                                                    send=send, scope=scope))
        if linked:
            answered = {"answer": answer, "at": now_iso(), "message": message or None,
                        "proposed_start": proposed_start.astimezone(timezone.utc).isoformat(timespec="seconds")
                        if proposed_start else None,
                        "proposed_end": proposed_end.astimezone(timezone.utc).isoformat(timespec="seconds")
                        if proposed_end else None, "by": "me", "sent": send}
            self.db.update_invite(linked["id"], "done", {"my_response": result["my_response"], "answered": answered})
        self._invalidate_cache("events:", "event:", "invite_detail:")
        return {"id": event_id, "my_response": result["my_response"], "sent": send}

    def remove_cancelled_invite(self, iid: int) -> dict:
        """Удалить отменённую встречу из календаря Exchange и закрыть карточку отмены."""
        inv = self.db.invite(iid)
        if inv is None:
            raise KeyError(iid)
        _invite_shape(inv)
        if inv["kind"] != "cancel":  # иначе так можно было бы удалить из календаря встречу, на которую ещё не ответили
            raise ValueError("Удалить из календаря можно только отменённую встречу")
        if inv.get("calendar_id"):
            try:
                self._call(lambda src: src.delete_event(inv["calendar_id"], scope="occurrence", message=""))
            except CalendarError:
                pass
        self._invalidate_cache("events:", "event:", "invite_detail:")
        return self.db.update_invite(iid, "done", {"removed": True})

    def attachment(self, event_id: str, attachment_id: str) -> Optional[tuple]:
        if not event_id or not attachment_id:
            raise ValueError("Нужны event_id и attachment_id")
        return self._call(lambda src: src.attachment(event_id, attachment_id))

    def search_events(self, query: str, start: Optional[datetime] = None, end: Optional[datetime] = None) -> List[dict]:
        """Поиск встреч по теме, месту, организатору и категориям."""
        q = (query or "").strip().lower().replace("ё", "е")
        if len(q) < 2:
            raise ValueError("Введите хотя бы две буквы для поиска")
        now = datetime.now(timezone.utc)
        s = start or (now - timedelta(days=30))
        e = end or (now + timedelta(days=90))
        # Exchange view поддерживает до 62 дней за вызов — разбиваем на чанки
        found, cur = [], s
        while cur < e:
            nxt = min(e, cur + timedelta(days=60))
            found.extend(self.events(cur, nxt))
            cur = nxt
        seen, out = set(), []
        words = [w for w in q.split() if w]
        for ev in found:
            key = (ev.get("id"), ev.get("start"))
            if key in seen:
                continue
            seen.add(key)
            hay = " ".join([ev.get("subject") or "", ev.get("location") or "", ev.get("organizer") or "",
                            ev.get("organizer_name") or "", " ".join(ev.get("categories") or []),
                            ev.get("category") or ""]).lower().replace("ё", "е")
            if all(w in hay for w in words):
                out.append(ev)
        return sorted(out, key=lambda x: x["start"])[:50]

    def parse_command_llm(self, text: str, known_people: Sequence[dict] = (), context: str = "") -> dict:
        """Умный разбор фразы планирования через GigaCode; при недоступности LLM — мягкий fallback."""
        import json as _json
        text = (text or "").strip()[:1000]
        if not text:
            return {"used_llm": False}
        if not self.check_llm().get("ready"):
            return {"used_llm": False}
        now_local = datetime.now().astimezone()
        people_hint = "\n".join("- {} <{}>".format(p.get("name") or "", p.get("email") or "")
                                for p in list(known_people)[:40] if p.get("email"))
        prompt = (
            "Разбери запрос на создание встречи в JSON. Сейчас {now} ({wd}).\n"
            "Известные коллеги:\n{people}\n\n"
            "{context}"
            "Запрос: {text}\n\n"
            "Верни ТОЛЬКО JSON без пояснений со следующими опциональными полями:\n"
            '{{"subject": "тема или пусто", "duration": число_минут, "attendees": ["email"], '
            '"optional": ["email"], "from_date": "YYYY-MM-DD", "days": число_дней, '
            '"all_day": false, "online": true, "body": "повестка или пусто", '
            '"recurrence": null или {{"freq": "daily|weekly|monthly", "interval": 1, "count": 4}}}}'
        ).format(now=now_local.strftime("%Y-%m-%d %H:%M"), wd=now_local.strftime("%A"),
                 people=people_hint or "(нет)", text=text,
                 context="Сегодняшний разговор (на него могут ссылаться: «с ним же», «перенеси её»):\n{}\n\n".format(
                     context[-3000:]) if context else "")
        try:
            raw = self.llm(purpose="Разбор команды планирования").complete(prompt, timeout=15)
            m = re.search(r"\{.*\}", raw or "", re.S)
            parsed = _json.loads(m.group(0)) if m else None
            if isinstance(parsed, dict):
                parsed["used_llm"] = True
                return parsed
        except Exception:  # noqa: BLE001
            pass
        return {"used_llm": False}

    # --- люди и переговорные ----------------------------------------------------
    def free_busy(self, emails: Sequence[str], start: datetime, end: datetime) -> Dict[str, dict]:
        _check_range(start, end)
        emails = _emails(emails)
        out = self._call(lambda src: src.free_busy(emails, start, end))
        for info in out.values():
            wh = info.get("working_hours")
            if wh:
                info["work"] = [{"start": a.isoformat(timespec="seconds"), "end": b.isoformat(timespec="seconds")}
                                for a, b in workhours.intervals(wh, start, end)]
                info["working_hours"] = workhours.summary(wh)
        return out

    def shared(self, email: str, start: datetime, end: datetime) -> dict:
        _check_range(start, end)
        email = _emails([email])[0]
        key = "shared:{}:{}:{}".format(
            email.lower(),
            start.astimezone(timezone.utc).isoformat(timespec="minutes"),
            end.astimezone(timezone.utc).isoformat(timespec="minutes"),
        )

        def _load():
            out = dict(self._call(lambda src: src.shared_events(email, start, end)))
            out["name"] = self.names([email]).get(email.lower(), "")
            out["events"] = [_with_link(dict(e)) for e in out.get("events") or []]
            if out.get("mode") == "full":
                self.links_from_bodies(out["events"])
            return out

        return self._cached(key, 120, 86400, _load)

    def my_name(self) -> str:
        me = self._call(lambda src: src.me())
        return self.names([me]).get(me.lower(), "")

    def rooms(self) -> List[dict]:
        return self._cached("rooms", 86400, 7 * 86400, lambda: self._call(lambda src: src.rooms()))

    def find_slots(self, attendees: Sequence[str], duration_min: int, start_from: Optional[datetime] = None,
                   days: Optional[int] = None, count: Optional[int] = None, include_me: bool = True) -> dict:
        """Общие свободные окна участников планируемой встречи."""
        s = self.db.settings()
        if not 5 <= duration_min <= 8 * 60:
            raise ValueError("Длительность от 5 минут до 8 часов")
        days = days or int(s["slot_search_days"])
        if not 1 <= days <= 31:
            raise ValueError("Искать можно на 1–31 день вперёд")
        people = _emails(attendees) if attendees else []
        if include_me:
            me = self._call(lambda src: src.me())
            if me.lower() not in {p.lower() for p in people}:
                people = [me] + people
        if not people:
            raise ValueError("Нужен хотя бы один участник")
        start_from = max(start_from or datetime.now(timezone.utc), datetime.now(timezone.utc))
        until = start_from + timedelta(days=days + 1)
        fb = self._call(lambda src: src.free_busy(people, start_from, until))
        ok = {e: i for e, i in fb.items() if "error" not in i}
        blocks = busy_blocks(ok)
        window = (s["work_start"], s["work_end"], s["work_days"])
        if s["work_hours_source"] == "outlook":
            # окно должно попасть в рабочее время каждого, у кого оно задано в Outlook
            for info in ok.values():
                if info.get("working_hours"):
                    blocks += workhours.off_blocks(info["working_hours"], start_from, until)
            me = self._call(lambda src: src.me()).lower()
            if include_me and any(e.lower() == me and i.get("working_hours") for e, i in ok.items()):
                window = ("00:00", "23:59", ALL_DAYS)  # мои часы уже в блоках, настройки не нужны
        slots = find_free_slots(blocks, start_from, timedelta(minutes=duration_min), window[0], window[1],
                                count or int(s["free_slots_count"]), days, window[2])
        return {"slots": slots, "attendees": [
            {"email": e, "ok": "error" not in i, "error": i.get("error"), "busy_count": len(i.get("blocks") or []),
             "working_hours": workhours.summary(i["working_hours"]) if i.get("working_hours") else None}
            for e, i in fb.items()]}

    # --- состояние --------------------------------------------------------------
    def llm(self, timeout: Optional[float] = None, purpose: str = "", title: str = "") -> LLMClient:
        """Клиент модели; purpose и title — подпись запроса в журнале отладки (title по умолчанию — сам запрос)."""
        s = self.db.settings()
        return LLMClient(self.gigacode, s["llm_model"], timeout if timeout is not None else float(s["llm_timeout"]),
                         purpose=purpose, title=title, log=self.db.add_ai_log if s.get("debug_log", True) else None)

    def check_llm(self, fresh: bool = False, reload: bool = False) -> dict:
        at, cached = self._llm_cache
        if cached and not fresh and not reload and time.time() - at < LLM_CHECK_TTL:
            return cached
        out = self.llm(timeout=10).check(reload=reload)
        out["hint"] = hint_for("llm", out["error"])
        self._llm_cache = (time.time(), out)
        return out

    def health(self) -> dict:
        s = self.db.settings()
        configured = self.configured(s)
        error = self.status["last_error"]
        if not configured:
            state = "not_configured"
        elif error:
            state = "error"
        elif self.status["last_ok"]:
            state = "ok"
        else:
            state = "connecting"
        return {
            "exchange": {"state": state, "fake": self.fake, "server": s["ews_server"] or None,
                         "email": s["ews_email"] or None, "polling": bool(s["polling_enabled"]),
                         "last_poll": self.status["last_poll"], "last_ok": self.status["last_ok"],
                         "error": error, "hint": hint_for("exchange", error)},
            "llm": self.check_llm(),
            "invites": self.db.invite_counts(),
            "errors_24h": self.db.errors_last_day(),
            "uptime_s": int(time.time() - self.started_at),
        }


def _with_link(item: dict, *texts: str) -> dict:
    """online — ссылка на видеовстречу (Jazz первым) из места и текста; в location вместо адреса — «Jazz»."""
    raw = item.get("location") or ""
    link = links.find(raw, *texts) or item.get("online")  # у приглашений ссылку находит источник при получении
    item["online"] = link
    if link and raw:
        item["location_raw"] = raw
        # «Jazz» в месте без адреса тоже приводим к одной подписи; место без упоминания не трогаем
        item["location"] = links.tidy_location(raw, links.find(raw) or (link if links.mentioned(raw) else None))
    return item


def _emails(values: Sequence[str]) -> List[str]:
    out, seen = [], set()
    for v in values:
        addr = str(v).strip()
        if not addr:
            continue
        if not EMAIL_RE.match(addr):
            raise ValueError("Неверный адрес: {}".format(v))
        if addr.lower() not in seen:
            seen.add(addr.lower())
            out.append(addr)
    if len(out) > MAX_PEOPLE:
        raise ValueError("Не больше {} адресов за раз".format(MAX_PEOPLE))
    if not out:
        raise ValueError("Нужен хотя бы один адрес")
    return out


def _check_range(start: datetime, end: datetime) -> None:
    if end <= start:
        raise ValueError("Конец периода должен быть позже начала")
    if end - start > timedelta(days=MAX_RANGE_DAYS):
        raise ValueError("Период не длиннее {} дней".format(MAX_RANGE_DAYS))


def is_login(name: Optional[str], email: str) -> bool:
    """Вместо ФИО пришёл адрес, логин (IIvanov, SBRF\\IIvanov) или ничего."""
    n = (name or "").strip()
    if not n or "@" in n or "\\" in n:
        return True
    return n.lower() == email.split("@")[0].lower() or (" " not in n and "," not in n and bool(LOGIN_RE.fullmatch(n)))


def _clean_recurrence(spec) -> dict:
    if not isinstance(spec, dict):
        raise ValueError("recurrence — объект")
    freq = str(spec.get("freq") or "")
    if freq not in ("daily", "weekly", "monthly"):
        raise ValueError("recurrence.freq: daily, weekly или monthly")
    interval = int(spec.get("interval") or 1)
    if not 1 <= interval <= 52:
        raise ValueError("recurrence.interval: от 1 до 52")
    out = {"freq": freq, "interval": interval}
    if spec.get("count") is not None:
        count = int(spec["count"])
        if not 1 <= count <= 100:
            raise ValueError("recurrence.count: от 1 до 100")
        out["count"] = count
    if spec.get("until"):
        parse_iso(str(spec["until"]))
        out["until"] = str(spec["until"])
    if spec.get("weekdays"):
        wds = [int(d) for d in spec["weekdays"]]
        if not all(0 <= d <= 6 for d in wds):
            raise ValueError("recurrence.weekdays: числа 0..6")
        out["weekdays"] = sorted(set(wds))
    return out
