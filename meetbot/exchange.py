"""Календарь Exchange по EWS. Вход по Kerberos SPNEGO из KCM-кэша доменной сессии, без паролей.

Подключение повторяет mail-tools: Configuration(auth_type=NOAUTH), Account(autodiscover=False,
access_type=DELEGATE) и KerberosProtocol, который ставит заголовок Negotiate на каждый запрос.
URL EWS exchangelib строит сам: https://<server>/EWS/Exchange.asmx.

Все времена наружу — ISO в UTC. Контракт словарей тот же, что у тестового календаря (fake.py).
"""
from __future__ import annotations

import html
import re
from datetime import date, datetime, time, timedelta, timezone
from html.parser import HTMLParser
from typing import Dict, List, Optional, Sequence

from . import links, workhours
from .slots import local_tz

SERVER_RE = re.compile(r"[a-zA-Z0-9.-]+")
INLINE_IMAGE_BYTES = 2 * 1024 * 1024
PHOTO_TYPES = ("image/jpeg", "image/png", "image/gif")


class CalendarError(RuntimeError):
    """Понятная ошибка источника: показывается пользователю как есть."""


class ExchangeCalendar:
    EVENT_FIELDS = ("subject", "start", "end", "is_all_day", "location", "organizer", "my_response_type",
                    "legacy_free_busy_status", "is_cancelled", "is_meeting", "type", "categories", "sensitivity")
    INVITE_FIELDS = ("message_id", "subject", "sender", "datetime_received")

    def __init__(self, server: str, email: str, ca_bundle: str = ""):
        from exchangelib import DELEGATE, Account, Configuration
        from exchangelib.transport import NOAUTH

        from .kerberos import KerberosProtocol

        server, email = (server or "").strip(), (email or "").strip()
        if not email or not SERVER_RE.fullmatch(server):
            raise CalendarError("Укажите DNS-имя сервера без схемы и адрес ящика Exchange")
        # Авторизацию выполняет HTTP-адаптер, поэтому транспорт exchangelib не выбирает схему входа.
        config = Configuration(server=server.lower(), auth_type=NOAUTH)
        config.ca_bundle = ca_bundle
        self.email = email
        self.account = Account(primary_smtp_address=email, config=config, autodiscover=False, access_type=DELEGATE)
        self.account.protocol = KerberosProtocol(config=config)

    # --- проверка -------------------------------------------------------------
    def test(self) -> str:
        return "Подключено. Папка календаря: {}".format(self.account.calendar.name)

    def me(self) -> str:
        return self.email

    # --- свой календарь -------------------------------------------------------
    def events(self, start: datetime, end: datetime) -> List[dict]:
        view = self.account.calendar.view(start=_ews_utc(start), end=_ews_utc(end)).only(*self.EVENT_FIELDS)
        return sorted((_event_dict(e) for e in view), key=lambda e: e["start"])

    def bodies(self, ids: Sequence[str]) -> Dict[str, str]:
        """Только описания встреч (HTML или текст) по id — чтобы найти ссылку Jazz, когда в месте лишь слово «Jazz»."""
        out = {}
        items = self.account.fetch(ids=[(i, None) for i in ids], folder=self.account.calendar, only_fields=["body"])
        for item_id, item in zip(ids, items):
            if not isinstance(item, Exception):
                out[item_id] = str(item.body or "")
        return out

    def event(self, event_id: str) -> dict:
        """Встреча целиком: участники с ответами, переговорные, текст, связь с серией."""
        item = self._fresh(event_id)
        if item is None:
            raise CalendarError("Встреча не найдена: возможно, её удалили в Outlook")
        out = _event_dict(item)
        out.update(body=_text_body(item), body_html=_html_body(item), inline=_inline_images(item),
                   required=_attendees(item.required_attendees),
                   optional=_attendees(item.optional_attendees), rooms=_attendees(item.resources), series_id=None)
        if out["type"] in ("Occurrence", "Exception"):
            master = item.recurring_master()
            out["series_id"] = master.id if master else None
        return out

    def photo(self, email: str) -> Optional[tuple]:
        """Фото человека из Exchange (GetUserPhoto, Exchange 2013+): (байты, тип) или None, если фото нет."""
        try:
            data = _photo_service()(account=self.account).call(email=email, size="HR96x96")
        except Exception:  # noqa: BLE001 — нет фото, старый Exchange или сбой: показываем инициалы
            return None
        if not data:
            return None
        kind = ("image/png" if data[:8] == b"\x89PNG\r\n\x1a\n" else "image/gif" if data[:4] == b"GIF8"
                else "image/jpeg" if data[:3] == b"\xff\xd8\xff" else "")
        return (data, kind) if kind else None

    def search_people(self, query: str, limit: int = 10) -> List[dict]:
        """Люди из адресной книги по началу фамилии, имени или почты (ResolveNames, как подсказки в Outlook)."""
        try:
            found = self.account.protocol.resolve_names(names=[query], return_full_contact_data=True,
                                                        search_scope="ActiveDirectory")
        except Exception as e:  # noqa: BLE001
            raise CalendarError("Адресная книга недоступна: {}".format(e)) from e
        out, seen = [], set()
        for x in found:
            if not isinstance(x, tuple):
                continue  # «ничего не нашлось» приходит исключением в списке
            mailbox, contact = x
            email = _address(mailbox)
            if not email or email.lower() in seen or (mailbox.mailbox_type or "Mailbox") != "Mailbox":
                continue
            seen.add(email.lower())
            out.append({"email": email, "name": mailbox.name or (getattr(contact, "display_name", "") or ""),
                        "title": getattr(contact, "job_title", "") or "",
                        "department": getattr(contact, "department", "") or ""})
            if len(out) >= limit:
                break
        return out

    # --- приглашения из входящих -------------------------------------------
    def invites(self, since: datetime, limit: int = 200) -> List[dict]:
        """Приглашения и отмены, пришедшие после since. Обычные письма пропускаются."""
        from exchangelib.items import MeetingCancellation, MeetingRequest

        query = (self.account.inbox.filter(datetime_received__gte=_ews_utc(since))
                 .only(*self.INVITE_FIELDS).order_by("datetime_received"))
        out = []
        for item in query[:limit]:
            if isinstance(item, (MeetingRequest, MeetingCancellation)):
                full = self._fresh(item.id) or item  # в выборке только поля писем, у приглашения их больше
                out.append(_invite_dict(full))
        return out

    # --- другие люди -----------------------------------------------------------
    def free_busy(self, emails: Sequence[str], start: datetime, end: datetime) -> Dict[str, dict]:
        """Занятость людей и переговорных: {адрес: {"blocks": [...], "working_hours": {...} | None}}
        или {адрес: {"error": текст}}. Рабочее время — из Outlook человека (см. workhours.py)."""
        from exchangelib import EWSDateTime

        tz = self.account.default_timezone
        s = EWSDateTime.from_datetime(_py_utc(start)).astimezone(tz)
        e = EWSDateTime.from_datetime(_py_utc(end)).astimezone(tz)
        views = self.account.protocol.get_free_busy_info([(a, "Required", False) for a in emails], s, e,
                                                         merged_free_busy_interval=30, requested_view="Detailed")
        out = {}
        for email, view in zip(emails, views):
            if isinstance(view, Exception):
                out[email] = {"error": str(view) or type(view).__name__}
                continue
            blocks = []
            for ev in view.calendar_events or []:
                bs, be = (v if v.tzinfo else v.replace(tzinfo=tz) for v in (ev.start, ev.end))
                details = ev.details
                blocks.append({"start": _utc_iso(bs), "end": _utc_iso(be), "busy_type": ev.busy_type or "Busy",
                               "subject": (details.subject if details else "") or "",
                               "location": (details.location if details else "") or ""})
            out[email] = {"blocks": blocks, "working_hours": workhours.from_ews(view)}
        return out

    def shared_events(self, email: str, start: datetime, end: datetime) -> dict:
        """Чужой календарь: все встречи, если владелец дал доступ (mode=full), иначе занятость (mode=busy)."""
        denied = ""
        for folder in self._shared_calendars(email):
            try:
                if isinstance(folder, Exception):
                    raise folder
                events = []
                for e in folder.view(start=_ews_utc(start), end=_ews_utc(end)).only(*self.EVENT_FIELDS):
                    d = _event_dict(e)
                    if d["private"]:
                        d.update(subject="", location="")  # частную встречу владельца не раскрываем
                    d["owner"] = email
                    events.append(d)
                return {"mode": "full", "events": sorted(events, key=lambda x: x["start"])}
            except Exception as e:  # noqa: BLE001 — нет прав на папку: пробуем дальше, потом занятость
                denied = denied or (str(e) or type(e).__name__)
        info = self.free_busy([email], start, end).get(email) or {"error": "Нет ответа"}
        if "error" in info:
            return {"mode": "none", "events": [], "error": info["error"]}
        return {"mode": "busy", "denied": denied[:300], "events": [
            {"id": None, "subject": b["subject"], "location": b["location"], "start": b["start"], "end": b["end"],
             "free_busy": b["busy_type"], "all_day": False, "private": not b["subject"]} for b in info["blocks"]]}

    def _shared_calendars(self, email: str):
        """Папка «Календарь» коллеги двумя способами: по DistinguishedFolderId с его ящиком, как Outlook
        открывает общий календарь, и через Account владельца с моим входом (делегирование)."""
        from exchangelib import DELEGATE, Account
        from exchangelib.folders import Calendar, SingleFolderQuerySet
        from exchangelib.properties import DistinguishedFolderId, Mailbox

        try:
            yield SingleFolderQuerySet(account=self.account, folder=DistinguishedFolderId(
                id=Calendar.DISTINGUISHED_FOLDER_ID, mailbox=Mailbox(email_address=email))).resolve()
        except Exception as e:  # noqa: BLE001
            yield e
        try:
            other = Account(primary_smtp_address=email, config=self.account.protocol.config, autodiscover=False,
                            access_type=DELEGATE, default_timezone=self.account.default_timezone)
            other.protocol = self.account.protocol
            yield other.calendar
        except Exception as e:  # noqa: BLE001
            yield e

    def rooms(self) -> List[dict]:
        """Списки переговорных из адресной книги Exchange."""
        out = []
        for rl in self.account.protocol.get_roomlists():
            if isinstance(rl, Exception):
                continue
            try:
                rooms = [{"email": r.email_address, "name": r.name or r.email_address}
                         for r in self.account.protocol.get_rooms(rl.email_address) if not isinstance(r, Exception)]
            except Exception:  # noqa: BLE001 — один недоступный список не мешает остальным
                rooms = []
            out.append({"email": rl.email_address, "name": rl.name or rl.email_address,
                        "rooms": sorted(rooms, key=lambda r: r["name"])})
        return out

    # --- ответы и новые встречи ----------------------------------------------------
    def respond(self, item_id: Optional[str], calendar_id: Optional[str], answer: str, message: str = "",
                proposed_start: Optional[datetime] = None, proposed_end: Optional[datetime] = None,
                send: bool = True) -> dict:
        """Ответ организатору: accept, tentative или decline, с текстом и, если нужно, другим временем.

        Отвечаем на письмо-приглашение, а если его уже удалили — на встречу в календаре. Другое время
        (ProposedStart/End) Exchange понимает с версии 2013. send=False — «Не отправлять ответ»: ответ
        сохраняется только у меня (SaveOnly), организатор письма не получает.
        """
        from exchangelib.items import SAVE_ONLY, SEND_AND_SAVE_COPY

        item = self._fresh(item_id) or self._fresh(calendar_id)
        if item is None or not hasattr(item, "accept"):
            raise CalendarError("Приглашение не найдено: возможно, его удалили или уже ответили в Outlook")
        kwargs = {}
        if message:
            from exchangelib import Body
            kwargs["body"] = Body(message)
        if proposed_start and proposed_end:
            kwargs.update(proposed_start=_ews_utc(proposed_start), proposed_end=_ews_utc(proposed_end))
        method = {"accept": item.accept, "tentative": item.tentatively_accept, "decline": item.decline}[answer]
        try:
            method(message_disposition=SEND_AND_SAVE_COPY if send else SAVE_ONLY, **kwargs)
        except Exception as e:  # noqa: BLE001
            if "proposed_start" in kwargs and re.search(r"ProposedStart|supported_from|version", str(e), re.I):
                raise CalendarError("Сервер Exchange не принимает предложение времени (нужен Exchange 2013 или новее). "
                                    "Отклоните приглашение и напишите время в комментарии.") from e
            if re.search(r"ErrorItemNotFound|ErrorMeetingRequestIsOutOfDate", str(e)):
                raise CalendarError("Приглашение устарело: организатор его изменил или уже ответили в Outlook") from e
            raise
        return {"my_response": {"accept": "Accept", "tentative": "Tentative", "decline": "Decline"}[answer]}

    def create_meeting(self, subject: str, start: datetime, end: datetime, required: Sequence[str],
                       optional: Sequence[str] = (), room: str = "", location: str = "", body: str = "") -> dict:
        """Новая встреча в моём календаре с рассылкой приглашений участникам и переговорной."""
        from exchangelib import Body, CalendarItem
        from exchangelib.items import SEND_TO_ALL_AND_SAVE_COPY

        item = CalendarItem(
            account=self.account, folder=self.account.calendar, subject=subject,
            start=_ews_utc(start), end=_ews_utc(end), location=location or None, body=Body(body) if body else None,
            required_attendees=list(required) or None, optional_attendees=list(optional) or None,
            resources=[room] if room else None)
        item.save(send_meeting_invitations=SEND_TO_ALL_AND_SAVE_COPY)
        saved = self._fresh(item.id) or item
        return _event_dict(saved)

    def _fresh(self, item_id: Optional[str]):
        """Элемент с актуальным changekey и всеми полями."""
        if not item_id:
            return None
        found = list(self.account.fetch(ids=[(item_id, None)]))
        return found[0] if found and not isinstance(found[0], Exception) else None


# --- преобразование элементов EWS ---------------------------------------------
def _event_dict(e) -> dict:
    kind = e.type or "Single"
    end = e.end + timedelta(days=1) if e.is_all_day and not isinstance(e.end, datetime) else e.end
    return {"id": e.id, "subject": e.subject or "", "start": _utc_iso(e.start), "end": _utc_iso(end),
            "all_day": bool(e.is_all_day), "location": e.location or "", "organizer": _address(e.organizer),
            "organizer_name": (e.organizer.name if e.organizer else "") or "",
            "my_response": e.my_response_type or "", "free_busy": e.legacy_free_busy_status or "",
            "cancelled": bool(e.is_cancelled), "is_meeting": bool(e.is_meeting), "type": kind,
            "recurring": kind in ("Occurrence", "Exception", "RecurringMaster"),
            "categories": list(e.categories or []),
            "private": (getattr(e, "sensitivity", "") or "") in ("Private", "Confidential")}


def _invite_dict(item) -> dict:
    from exchangelib.items import MeetingCancellation

    sender = item.sender
    out = {"item_id": item.id, "message_id": item.message_id or item.id,
           "kind": "cancel" if isinstance(item, MeetingCancellation) else "request",
           "subject": item.subject or "", "sender": _address(sender), "sender_name": (sender.name if sender else "") or "",
           "received_at": _utc_iso(item.datetime_received), "body": _text_body(item)}
    if out["kind"] == "request":
        org = item.organizer
        cal = item.associated_calendar_item_id
        out.update(start=_utc_iso(item.start), end=_utc_iso(item.end), all_day=bool(item.is_all_day),
                   location=item.location or "", organizer=_address(org) or out["sender"],
                   organizer_name=(org.name if org else "") or out["sender_name"],
                   calendar_id=cal.id if cal else None, my_response=item.my_response_type or "",
                   allow_new_time=item.allow_new_time_proposal is not False,
                   required=_attendees(getattr(item, "required_attendees", None)),
                   optional=_attendees(getattr(item, "optional_attendees", None)),
                   recurring=bool(getattr(item, "recurrence", None)),
                   categories=list(getattr(item, "categories", None) or []))
    # ссылка на Jazz часто только в href HTML-письма, а текстовая версия её теряет
    out["online"] = links.find(out.get("location") or "", out["body"], _html_body(item))
    return out


def _attendees(values) -> List[dict]:
    return [{"email": _address(a.mailbox) or (a.mailbox.email_address or ""), "name": a.mailbox.name or "",
             "response": a.response_type or ""} for a in values or [] if a.mailbox]


def _address(mailbox) -> str:
    """Внутренние адресаты Exchange бывают без SMTP-адреса, тогда пусто."""
    address = (mailbox.email_address if mailbox else "") or ""
    return address if "@" in address else ""


def _text_body(item) -> str:
    return (getattr(item, "text_body", None) or html_to_text(str(item.body or "")))[:20000]


def _html_body(item) -> str:
    from exchangelib import HTMLBody
    return str(item.body)[:500000] if isinstance(item.body, HTMLBody) else ""


def _inline_images(item) -> Dict[str, str]:
    """Картинки из описания (баннеры, схемы, вставленные скриншоты) как data: — по Content-ID."""
    import base64
    from exchangelib.attachments import FileAttachment

    if "cid:" not in str(item.body or ""):
        return {}
    out = {}
    for a in item.attachments or []:
        ctype = (getattr(a, "content_type", "") or "").lower()
        if not isinstance(a, FileAttachment) or not a.content_id or not ctype.startswith("image/") or "svg" in ctype \
                or (a.size or 0) > INLINE_IMAGE_BYTES:
            continue
        try:
            out[a.content_id.strip("<>")] = "data:{};base64,{}".format(ctype, base64.b64encode(a.content).decode())
        except Exception:  # noqa: BLE001 — без картинки описание всё равно покажем
            continue
    return out


_PHOTO_SERVICE = None


def _photo_service():
    """GetUserPhoto в SOAP: в exchangelib его нет, а REST-адрес не пропустит Kerberos-адаптер."""
    global _PHOTO_SERVICE
    if _PHOTO_SERVICE is None:
        import base64

        from exchangelib.services.common import EWSAccountService
        from exchangelib.util import MNS, add_xml_child, create_element
        from exchangelib.version import EXCHANGE_2013

        class GetUserPhoto(EWSAccountService):
            SERVICE_NAME = "GetUserPhoto"
            supported_from = EXCHANGE_2013

            def call(self, email, size):
                for x in self._elems_to_objs(self._get_elements(payload=self.get_payload(email, size))):
                    if isinstance(x, Exception):
                        raise x
                    return x
                return None

            def get_payload(self, email, size):
                payload = create_element("m:{}".format(self.SERVICE_NAME))
                add_xml_child(payload, "m:Email", email)
                add_xml_child(payload, "m:SizeRequested", size)
                return payload

            @classmethod
            def _get_elements_in_container(cls, container):
                return [container]

            def _elem_to_obj(self, elem):
                data = elem.find("{{{}}}PictureData".format(MNS))
                return base64.b64decode(data.text) if data is not None and data.text else b""

        _PHOTO_SERVICE = GetUserPhoto
    return _PHOTO_SERVICE


def _py_utc(value):
    """Обычный datetime в UTC и из datetime Python, и из EWSDateTime (у EWSDateTime astimezone принимает
    только пояса exchangelib)."""
    if isinstance(value, datetime):
        return datetime.fromtimestamp(value.timestamp(), timezone.utc)
    return value


def _ews_utc(value: datetime):
    """EWSDateTime в UTC. Местный пояс Python приходит сокращением (MSK), которого exchangelib не знает."""
    from exchangelib import UTC, EWSDateTime
    return EWSDateTime.from_datetime(_py_utc(value)).astimezone(UTC)


def _utc_iso(value) -> str:
    """У событий на весь день вместо времени дата: считаем её полночью по местному времени."""
    if not isinstance(value, datetime):
        value = datetime.combine(value, time(0), local_tz()) if isinstance(value, date) else datetime.now(timezone.utc)
    return datetime.fromtimestamp(value.timestamp(), timezone.utc).isoformat(timespec="seconds")


class _TextExtractor(HTMLParser):
    SKIP = {"script", "style", "head"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts: List[str] = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        elif tag in ("br", "p", "div", "tr", "li"):
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.skip:
            self.skip -= 1

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data)


def html_to_text(raw: str) -> str:
    parser = _TextExtractor()
    try:
        parser.feed(raw)
        text = "".join(parser.parts)
    except Exception:  # noqa: BLE001 — кривой HTML не должен терять приглашение
        text = html.unescape(re.sub(r"<[^>]+>", " ", raw))
    text = re.sub(r"[ \t\xa0]+", " ", text)
    return re.sub(r"\n\s*\n\s*\n+", "\n\n", text).strip()
