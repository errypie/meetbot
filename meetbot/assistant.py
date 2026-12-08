"""Чат-ассистент meetbot: утренний брифинг, ИИ-саммари приглашений, ответы по кэшу БД и черновики встреч."""
from __future__ import annotations

import re
from datetime import datetime, time as dtime, timedelta
from typing import Dict, List, Optional, Tuple

from . import replies
from .llm import LLMError, SessionGone, transcript
from .slots import is_busy, local_tz, parse_iso

WD_NAMES = ("понедельник", "вторник", "среду", "четверг", "пятницу", "субботу", "воскресенье")
WD_NOM = ("Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье")
WD_SHORT = ("Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс")

SCHEDULE_RE = re.compile(
    r"(постав\w*|назнач\w*|запланир\w*|созда\w*|созвон\w*|организу\w*|забронир\w*|фокус[-\s]*врем\w*|найди\s+\d+|найти\s+\d+|найди\s+час|найди\s+окно\s+с)",
    re.I,
)
AUDIT_RE = re.compile(r"(аудит|нагрузк\w*|сколько\s+час\w*|статистик\w*\s+недел\w*|аналитик\w*)", re.I)
FREE_RE = re.compile(r"(свободн\w*\s+окн\w*|когда\s+я?\s*свобод\w*|окна\s+на|свободн\w*\s+слот\w*|свободно\s+завтра|свободно\s+сегодня)", re.I)
HELP_RE = re.compile(r"(помощь|что\s+ты\s+умеешь|как\s+пользоваться|команд\w*|подскаж\w*\s+как)", re.I)
URL_RE = re.compile(r"https?://\S+")
EMAIL_IN_TEXT = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")

# --- единый контекст беседы на день ----------------------------------------------------
CONTEXT_CHARS = 12000  # сколько последних реплик дня отдаём модели (с конца)
SESSION_STATE = "assistant_session"  # {day, sid, seen}: живая сессия gigacode-serve на сегодня
SYSTEM_PROMPT = ("Ты — ИИ-ассистент календаря meetbot. Помогаешь сотруднику с встречами: расписание, приглашения, "
                 "свободное время, участники. Отвечай кратко, по-деловому, по-русски. Помни весь сегодняшний "
                 "разговор и опирайся на него, если пользователь ссылается на сказанное раньше.")


def _turn(m: dict) -> Optional[dict]:
    """Сообщение из истории в реплику для модели; черновик — с темой, временем и участниками."""
    text = (m.get("text") or "").strip()
    if m.get("kind") == "draft":
        p = m.get("payload") or {}
        slots = p.get("slots") or []
        when = ", ".join("{} {}–{}".format(parse_iso(x["start"]).astimezone(local_tz()).strftime("%d.%m"),
                                          _hhmm(parse_iso(x["start"])), _hhmm(parse_iso(x["end"]))) for x in slots[:3])
        who = ", ".join("{} <{}>".format(a.get("name") or "", a.get("email")) for a in p.get("attendees") or [])
        text += " [черновик «{}», {} мин; варианты: {}; участники: {}; {}]".format(
            p.get("subject") or "", p.get("duration") or "", when or "нет", who or "только я",
            "добавлено в календарь" if p.get("committed") else "ещё не подтверждён")
    if m.get("kind") == "respond":
        p = m.get("payload") or {}
        text += " [ответы на встречи: {}]".format("; ".join(
            "«{}» {} — {}{}".format(it.get("subject"), parse_iso(it["start"]).astimezone(local_tz()).strftime("%d.%m %H:%M"),
                                    it.get("choice"), ", отправлено" if it.get("done") else
                                    (", ошибка: " + it["error"]) if it.get("error") else "")
            for it in p.get("items") or [] if it.get("selected")) or "ничего не отмечено")
    if not text:
        return None
    return {"role": "user" if m.get("role") == "user" else "assistant", "content": text}


def day_history(worker, now: datetime, before_id: Optional[int] = None, after_id: int = 0) -> List[dict]:
    """Сегодняшние реплики (по местному времени) между after_id и before_id, не длиннее CONTEXT_CHARS."""
    start = datetime.combine(now.astimezone(local_tz()).date(), dtime(0, 0), local_tz())
    msgs = worker.db.chat_messages_since(start, after_id)
    turns = [t for t in (_turn(m) for m in msgs if before_id is None or m["id"] < before_id) if t]
    out, size = [], 0
    for t in reversed(turns):
        size += len(t["content"])
        if size > CONTEXT_CHARS:
            break
        out.append(t)
    return list(reversed(out))


def ask_with_context(worker, prompt: str, now: datetime, user_msg_id: int, timeout: float = 18) -> str:
    """Вопрос модели с памятью о сегодняшнем разговоре.

    giga-proxy: прошлые реплики дня уходят в messages. gigacode-serve: один живой чат на день — агент сам
    помнит разговор, а мы досылаем только то, что прошло мимо него (черновики, ответы без модели). Сессия
    пропала (перезапуск serve) — открываем новую и пересказываем ей весь день.
    """
    llm = worker.llm()
    if llm.backend != "serve":
        return llm.complete(prompt, SYSTEM_PROMPT, timeout=timeout, history=day_history(worker, now, user_msg_id))
    day = now.astimezone(local_tz()).date().isoformat()
    st = worker.db.get_state(SESSION_STATE) or {}
    for _ in range(2):
        fresh = st.get("day") != day or not st.get("sid")
        if fresh:
            if st.get("sid"):
                llm.session_close(st["sid"])
            st = {"day": day, "sid": llm.session_open("meetbot · ассистент · {}".format(day)), "seen": 0}
            worker.db.set_state(SESSION_STATE, st)
        missed = day_history(worker, now, user_msg_id, st.get("seen") or 0)
        text = prompt
        if missed:
            text = "Что было в чате без тебя:\n{}\n\n{}".format(transcript(missed), prompt)
        if fresh:
            text = "{}\n\n{}".format(SYSTEM_PROMPT, text)
        try:
            return llm.session_say(st["sid"], text, timeout=max(timeout, 40))
        except SessionGone:
            st = {}
    raise LLMError("gigacode-serve: не удалось открыть сессию")


def _mark_seen(worker, msg_id: int) -> None:
    """Живая сессия уже знает всё до msg_id включительно — это не нужно пересылать."""
    st = worker.db.get_state(SESSION_STATE)
    if st and st.get("sid"):
        st["seen"] = max(int(st.get("seen") or 0), msg_id)
        worker.db.set_state(SESSION_STATE, st)


def reset_context(worker) -> None:
    """«Очистить чат»: забываем и сегодняшнюю сессию gigacode-serve."""
    st = worker.db.get_state(SESSION_STATE)
    if st and st.get("sid"):
        try:
            worker.llm().session_close(st["sid"])
        except Exception:  # noqa: BLE001
            pass
    worker.db.set_state(SESSION_STATE, {})


def _norm(s: str) -> str:
    return (s or "").lower().replace("ё", "е")


def _same_name(word: str, part: str) -> bool:
    a, b = _norm(word), _norm(part)
    if len(b) < 4:
        return False
    i = 0
    while i < len(a) and i < len(b) and a[i] == b[i]:
        i += 1
    return i >= max(4, len(b) - 2)


def _hhmm(dt: datetime) -> str:
    return dt.astimezone(local_tz()).strftime("%H:%M")


def _day_bounds(d: datetime) -> Tuple[datetime, datetime]:
    tz = local_tz()
    loc = d.astimezone(tz)
    s = datetime.combine(loc.date(), dtime(0, 0), tz)
    return s, s + timedelta(days=1)


def _plural(n: int, one: str, few: str, many: str) -> str:
    m10, m100 = n % 10, n % 100
    if m10 == 1 and m100 != 11:
        return one
    if 2 <= m10 <= 4 and not (12 <= m100 <= 14):
        return few
    return many


# --- саммари приглашения -------------------------------------------------------
def summarize_invite(worker, inv: dict) -> str:
    """Короткое саммари приглашения (1–2 предложения); кэшируется внутри записи приглашения в SQLite."""
    if inv.get("summary"):
        return inv["summary"]
    body = URL_RE.sub("", inv.get("body") or "").strip()
    body = re.sub(r"\s+", " ", body)
    summary = ""
    if body and worker.check_llm().get("ready"):
        prompt = (
            "Напиши краткое саммари приглашения на встречу на русском языке (1–2 коротких предложения, без воды): "
            "зачем собирают встречу и что обсуждается.\n"
            "Тема: {subj}\nОрганизатор: {org}\nТекст: {body}"
        ).format(subj=inv.get("subject") or "", org=inv.get("organizer_name") or inv.get("organizer") or "",
                 body=body[:2500])
        try:
            res = (worker.llm().complete(prompt, timeout=12) or "").strip()
            if res:
                summary = re.sub(r"\s+", " ", res)[:360]
        except Exception:  # noqa: BLE001
            summary = ""
    if not summary:
        if body:
            # берём первые содержательные предложения без приветствий и ссылок Подключиться
            clean = re.sub(r"^(коллеги,?\s*)?(добрый\s+день|здравствуйте|привет)[!.,\s]*", "", body, flags=re.I)
            clean = re.sub(r"подключиться\s+к\s+\S+\s*:?.*", "", clean, flags=re.I).strip()
            sents = [s.strip() for s in re.split(r"(?<=[.!?])\s+", clean) if len(s.strip()) > 8]
            summary = " ".join(sents[:2])[:280] if sents else clean[:240]
        if not summary:
            org = inv.get("organizer_name") or inv.get("organizer") or "Организатор"
            req_n = len(inv.get("required") or [])
            summary = "{} приглашает на встречу «{}» ({} {}).".format(
                org, inv.get("subject") or "без темы", req_n, _plural(req_n, "участник", "участника", "участников"))
    if inv.get("id"):
        worker.db.update_invite(inv["id"], None, {"summary": summary})
    inv["summary"] = summary
    return summary


# --- сводка дня, повестка и аудит недели (из кэша БД) ---------------------------
def _free_windows(events: List[dict], day_start: datetime, ws_hm: str, we_hm: str, now: datetime) -> List[Tuple[datetime, datetime]]:
    tz = local_tz()
    d = day_start.astimezone(tz).date()
    ws_h, ws_m = map(int, ws_hm.split(":"))
    we_h, we_m = map(int, we_hm.split(":"))
    lo = max(datetime.combine(d, dtime(ws_h, ws_m), tz), now.astimezone(tz))
    # округляем вверх до 15 мин
    rem = lo.minute % 15
    if rem:
        lo = (lo + timedelta(minutes=15 - rem)).replace(second=0, microsecond=0)
    else:
        lo = lo.replace(second=0, microsecond=0)
    hi = datetime.combine(d, dtime(we_h, we_m), tz)
    if hi <= lo:
        return []
    busy = []
    for e in events:
        if e.get("cancelled") or e.get("all_day") or not is_busy(e):
            continue
        s, en = parse_iso(e["start"]).astimezone(tz), parse_iso(e["end"]).astimezone(tz)
        if en > lo and s < hi:
            busy.append((max(lo, s), min(hi, en)))
    busy.sort(key=lambda x: x[0])
    merged: List[Tuple[datetime, datetime]] = []
    for s, en in busy:
        if merged and s <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], en))
        else:
            merged.append((s, en))
    windows = []
    cur = lo
    for s, en in merged:
        if s - cur >= timedelta(minutes=30):
            windows.append((cur, s))
        cur = max(cur, en)
    if hi - cur >= timedelta(minutes=30):
        windows.append((cur, hi))
    return windows


def week_audit(worker, now: datetime) -> dict:
    tz = local_tz()
    loc = now.astimezone(tz)
    monday = datetime.combine(loc.date() - timedelta(days=loc.weekday()), dtime(0, 0), tz)
    friday_end = monday + timedelta(days=5)
    try:
        evs = worker.events(monday, friday_end)
    except Exception:  # noqa: BLE001
        evs = []
    meetings = [e for e in evs if not e.get("cancelled") and not e.get("all_day") and is_busy(e)]
    total_min = 0
    by_day = [0] * 5
    recurring = 0
    bank = 0
    for e in meetings:
        s, en = parse_iso(e["start"]).astimezone(tz), parse_iso(e["end"]).astimezone(tz)
        dur = max(0, int((en - s).total_seconds() // 60))
        total_min += dur
        wd = s.weekday()
        if 0 <= wd < 5:
            by_day[wd] += dur
        if e.get("recurring"):
            recurring += 1
        if "Общебанковское" in (e.get("categories") or []):
            bank += 1
    work_total_min = 5 * 9 * 60
    focus_min = max(0, work_total_min - total_min)
    busiest_idx = max(range(5), key=lambda i: by_day[i]) if any(by_day) else 0
    return {
        "meetings_count": len(meetings),
        "total_hours": round(total_min / 60.0, 1),
        "focus_hours": round(focus_min / 60.0, 1),
        "load_pct": min(100, round(total_min * 100 / max(1, work_total_min))),
        "recurring_count": recurring,
        "bank_count": bank,
        "busiest_day": WD_NOM[busiest_idx],
        "busiest_hours": round(by_day[busiest_idx] / 60.0, 1),
        "by_day": [{"day": WD_SHORT[i], "hours": round(by_day[i] / 60.0, 1)} for i in range(5)],
    }


def build_feed(worker) -> dict:
    """Собирает полное состояние страницы «Ассистент» из SQLite-кэша без лишних запросов к Exchange."""
    tz = local_tz()
    now = datetime.now(tz)
    day_s, day_e = _day_bounds(now)
    s = worker.db.settings()
    wh = worker.my_hours()
    ws_hm = wh.get("start") or s["work_start"]
    we_hm = wh.get("end") or s["work_end"]

    try:
        today_evs = worker.events(day_s, day_e)
    except Exception:  # noqa: BLE001
        today_evs = []

    all_invites = worker.invites()
    open_invites = [i for i in all_invites if i["status"] != "done" and i["kind"] == "request"]
    for inv in open_invites[:8]:
        summarize_invite(worker, inv)
        dec = inv.get("decision") or {}
        if dec.get("proposed") and parse_iso(dec["proposed"]["start"]) > now:
            inv["suggested_slot"] = dec["proposed"]
    # Синхронизация карточек и чтение истории выполняются вместе.
    with worker.assistant_lock:
        msgs = worker.db.chat_messages(100)
        posted_inv_ids = {m["payload"].get("invite_id") for m in msgs if m["kind"] == "invite"}
        for inv in reversed(open_invites[:6]):
            if inv["id"] not in posted_inv_ids:
                worker.db.add_chat_message("assistant", "invite", inv.get("summary") or "", {"invite_id": inv["id"]})
        msgs = worker.db.chat_messages(100)

    # повестка дня + свободные окна для правой колонки
    today_timed = [e for e in today_evs if not e.get("cancelled") and not e.get("all_day")]
    is_workday = now.weekday() in wh["days"]
    windows = _free_windows(today_evs, day_s, ws_hm, we_hm, day_s) if is_workday else []
    agenda = []
    for e in today_timed:
        agenda.append({"kind": "event", "start": e["start"], "end": e["end"], "event": e})
    for a, b in windows:
        if b > now and (b - a) >= timedelta(minutes=45):
            agenda.append({"kind": "free", "start": a.isoformat(timespec="seconds"), "end": b.isoformat(timespec="seconds")})
    agenda.sort(key=lambda x: x["start"])

    # расчёт брифинга
    busy_today = [e for e in today_timed if is_busy(e)]
    total_min = sum(max(0, int((parse_iso(e["end"]) - parse_iso(e["start"])).total_seconds() // 60)) for e in busy_today)
    conf_n = sum(1 for i in open_invites if i.get("conflicts"))
    future_win = _free_windows(today_evs, day_s, ws_hm, we_hm, now) if is_workday else []
    best_win = max(future_win, key=lambda w: w[1] - w[0]) if future_win else None

    my_name = worker.my_name()
    parts = [p for p in my_name.split() if p]
    # В ФИО «Иванов Иван Иванович» имя обычно второе слово
    first_name = parts[1] if len(parts) >= 2 else (parts[0] if parts else "")
    hour = now.hour
    greet = "Доброе утро" if hour < 12 else "Добрый день" if hour < 18 else "Добрый вечер"
    hrs_txt = "{} ч {}".format(total_min // 60, "{} мин".format(total_min % 60) if total_min % 60 else "").strip() if total_min >= 60 else "{} мин".format(total_min)
    brief_parts = [
        "{}{}!".format(greet, ", {}".format(first_name) if first_name else ""),
        "Сегодня {} {}{}.".format(
            len(busy_today),
            _plural(len(busy_today), "встреча", "встречи", "встреч"),
            " ({})".format(hrs_txt) if busy_today else "",
        ),
    ]
    if best_win:
        brief_parts.append("Свободное окно для работы без отвлечений: {}–{}.".format(_hhmm(best_win[0]), _hhmm(best_win[1])))
    if open_invites:
        brief_parts.append("Ждут решения {} {}{}.".format(
            len(open_invites),
            _plural(len(open_invites), "приглашение", "приглашения", "приглашений"),
            " ({} с пересечением)".format(conf_n) if conf_n else "",
        ))
    briefing = {
        "text": " ".join(brief_parts),
        "date_label": "{}, {} {}".format(WD_SHORT[now.weekday()], now.day,
                                         ("января", "февраля", "марта", "апреля", "мая", "июня",
                                          "июля", "августа", "сентября", "октября", "ноября", "декабря")[now.month - 1]),
        "meetings": len(busy_today),
        "conflicts": conf_n,
        "free_window": {"start": best_win[0].isoformat(timespec="seconds"), "end": best_win[1].isoformat(timespec="seconds"),
                        "label": "{}–{}".format(_hhmm(best_win[0]), _hhmm(best_win[1]))} if best_win else None,
    }

    auto_done = [
        i for i in all_invites
        if i.get("answered")
    ][:5]

    return {
        "briefing": briefing,
        "messages": msgs,
        "invites": {i["id"]: i for i in open_invites},
        "open_count": len(open_invites),
        "agenda": agenda,
        "auto_actions": auto_done,
        "week_stats": week_audit(worker, now),
    }


# --- обработка сообщений пользователя в чате -----------------------------------
def _known_directory(worker) -> List[dict]:
    seen: Dict[str, dict] = {}
    me = ""
    try:
        me = worker._call(lambda src: src.me()).lower()
    except Exception:  # noqa: BLE001
        pass
    for inv in worker.db.invites(limit=100):
        for p in (inv.get("required") or []) + (inv.get("optional") or []):
            em = (p.get("email") or "").lower()
            if em and em != me and em not in seen:
                seen[em] = {"email": p["email"], "name": p.get("name") or p["email"]}
        org = (inv.get("organizer") or "").lower()
        if org and org != me and org not in seen:
            seen[org] = {"email": inv["organizer"], "name": inv.get("organizer_name") or inv["organizer"]}
    return list(seen.values())


def _extract_people(worker, text: str, directory: List[dict]) -> List[dict]:
    found: List[dict] = []
    added = set()

    def _add(p: dict):
        k = p["email"].lower()
        if k not in added:
            added.add(k)
            found.append({"email": p["email"], "name": p.get("name") or p["email"]})

    for em in re.findall(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+", text):
        hit = next((p for p in directory if p["email"].lower() == em.lower()), None)
        _add(hit or {"email": em, "name": em})

    STOP = {"Найди", "Найти", "Поставь", "Поставить", "Назначь", "Создай", "Созвон", "Встреча", "Встречу",
            "Сегодня", "Завтра", "Послезавтра", "Сделай", "Запланируй", "Забронируй", "Фокус", "Обсудить",
            "Архитектуру", "Интеграции", "Свободные", "Аудит", "Покажи", "Расскажи", "Когда", "Сколько"}
    words = [w for w in re.sub(r"[,.;!?«»\"()]", " ", text).split() if re.match(r"^[А-ЯЁ][а-яё]{3,}$", w) and w not in STOP]
    for w in words:
        hit = next((p for p in directory if any(_same_name(w, part) for part in (p.get("name") or "").split())), None)
        if hit:
            _add(hit)
            continue
        # пробуем адресную книгу по префиксу фамилии (без падежного окончания)
        stem = w[:-2] if len(w) >= 6 else w[:4]
        try:
            remote = worker.search_people(stem)
            hit_r = next((p for p in remote if any(_same_name(w, part) for part in (p.get("name") or "").split())), None)
            if hit_r:
                _add(hit_r)
        except Exception:  # noqa: BLE001
            pass
    return found


def _parse_schedule_params(text: str, now: datetime) -> Tuple[int, datetime, int, Optional[int], str]:
    """Возвращает (duration_min, from_dt, days, preferred_hour_from, clean_topic)."""
    t = _norm(text)
    tz = local_tz()
    loc = now.astimezone(tz)

    # «после 14:00», «не раньше 15», «начиная с 14:30» — с какого времени искать. Убираем из текста для
    # длительности, иначе «после 14 часов» превращалось в встречу на 14 часов.
    after = re.search(r"(?:после|позже|не\s+раньше|начиная\s+с|(?<![а-я])с)\s+(\d{1,2})(?:[:.](\d{2}))?"
                      r"(?:\s*(?:час\w*|ч(?![а-я])))?(?![\d:.])", t)
    t_dur = t[:after.start()] + " " + t[after.end():] if after else t

    duration = 30
    m_min = re.search(r"(\d+)\s*(?:мин|м(?![а-я]))", t_dur)
    m_hr = re.search(r"(\d+(?:[.,]\d+)?)\s*(?:час\w*|ч(?![а-я]))", t_dur)
    if m_min:
        duration = int(m_min.group(1))
    elif m_hr:
        duration = round(float(m_hr.group(1).replace(",", ".")) * 60)
    elif "полтора час" in t:
        duration = 90
    elif "полчаса" in t:
        duration = 30
    elif re.search(r"(^|[^а-я])час[ау]?(?![а-я])", t_dur):
        duration = 60
    duration = max(15, min(480, duration))

    base_date = loc.date()
    days = 7
    if "послезавтра" in t:
        base_date, days = loc.date() + timedelta(days=2), 1
    elif "завтра" in t:
        base_date, days = loc.date() + timedelta(days=1), 1
    elif "сегодня" in t:
        base_date, days = loc.date(), 1
    elif "следующ" in t and "недел" in t:
        base_date = loc.date() + timedelta(days=7 - loc.weekday())
        days = 5
    else:
        wd_patterns = [("понедельник", 0), ("вторник", 1), ("сред", 2), ("четверг", 3), ("пятниц", 4)]
        for pat, wd in wd_patterns:
            if pat in t:
                delta = (wd - loc.weekday()) % 7
                if delta == 0:
                    delta = 7
                base_date, days = loc.date() + timedelta(days=delta), 1
                break

    pref_hour: Optional[int] = None
    pref_min = 0
    explicit_hm = re.search(r"(?:в|на)\s*(\d{1,2})[:.](\d{2})", t)
    explicit_h = re.search(r"(?:в|на)\s*(\d{1,2})\s*(?:час\w*|ч\b|:00)?(?![:\d])", t)
    if explicit_hm:
        pref_hour, pref_min = int(explicit_hm.group(1)), int(explicit_hm.group(2))
        if pref_hour > 23 or pref_min > 59:
            raise ValueError("Укажите время в формате ЧЧ:ММ")
    elif after and int(after.group(1)) <= 23 and int(after.group(2) or 0) <= 59:
        pref_hour, pref_min = int(after.group(1)), int(after.group(2) or 0)
    elif "после обеда" in t or "во второй половине" in t:
        pref_hour = 13
    elif "вечером" in t or "под вечер" in t:
        pref_hour = 16
    elif "утром" in t or "с утра" in t:
        pref_hour = 9
    elif explicit_h and 7 <= int(explicit_h.group(1)) <= 22:
        pref_hour = int(explicit_h.group(1))

    start_h = pref_hour if pref_hour is not None else (0 if base_date > loc.date() else loc.hour)
    from_dt = datetime.combine(base_date, dtime(max(0, min(23, start_h)), pref_min if pref_hour is not None else 0), tz)
    if from_dt < loc:
        from_dt = loc

    # извлекаем тему («обсудить ...», «по теме ...», «про ...» или фокус-время)
    topic = ""
    if "фокус" in t:
        topic = "Фокус-время"
    else:
        m_top = re.search(r"(?:обсудить|по теме|на тему|про|по поводу)\s+(.+)$", text.strip(), re.I)
        if m_top:
            raw_t = m_top.group(1).strip(" .!?«»\"")
            if raw_t:
                topic = raw_t[0].upper() + raw_t[1:]
    return duration, from_dt, days, pref_hour, topic


def _build_draft_reply(worker, text: str, now: datetime, mentions: List[dict] = (), context: str = "") -> dict:
    directory = _known_directory(worker)
    duration, from_dt, days, _pref_h, topic = _parse_schedule_params(text, now)
    # люди, выбранные через «/Фамилия», — точно по адресу; их слова не ищем в адресной книге ещё раз
    people = [{"email": m["email"], "name": m.get("name") or m["email"]} for m in mentions]
    rest = text
    for m in mentions:
        if m.get("label"):
            rest = rest.replace(m["label"], " ")
    known = {p["email"].lower() for p in people}
    people += [p for p in _extract_people(worker, rest, directory) if p["email"].lower() not in known]
    directory += [p for p in people if p["email"].lower() not in {d["email"].lower() for d in directory}]

    # если подключён GigaCode — уточняем тему, участников и длительность через LLM
    llm_res = worker.parse_command_llm(text, directory, context=context)
    if llm_res.get("used_llm"):
        if isinstance(llm_res.get("subject"), str):
            topic = llm_res["subject"].strip()[:255] or topic
        model_duration = llm_res.get("duration")
        if type(model_duration) is int and 15 <= model_duration <= 480:
            duration = model_duration
        if isinstance(llm_res.get("attendees"), list):
            guessed = {em.lower() for em in llm_res["attendees"] if isinstance(em, str)}
            existing = {p["email"].lower() for p in people}
            people.extend(p for p in directory if p["email"].lower() in guessed - existing)

    is_focus = "фокус" in _norm(text) and not people
    if not people and not is_focus and re.search(r"\bс\s+[А-ЯЁ][а-яё]{2,}", text):
        return worker.db.add_chat_message(
            "assistant", "text", "Не удалось найти участника. Укажите его почтовый адрес.")
    if not topic:
        if is_focus:
            topic = "Фокус-время (без отвлечений)"
        elif people:
            topic = "Встреча: " + ", ".join(p["name"].split()[0] for p in people[:3])
        else:
            topic = "Рабочий блок"

    # Один и тот же поиск учитывает рабочие часы владельца и участников.
    res = worker.find_slots([p["email"] for p in people], duration, from_dt, days, count=3)
    unavailable = [a["email"] for a in res["attendees"] if not a["ok"]]
    if unavailable or not res["attendees"]:
        text = "Не удалось проверить занятость: {}.".format(", ".join(unavailable) or "календарь недоступен")
        return worker.db.add_chat_message("assistant", "text", text)
    slots = res["slots"]
    if not slots:
        return worker.db.add_chat_message(
            "assistant", "text", "В указанный период нет свободных окон. Попробуйте другую дату или длительность.")
    tz_shifts = {}
    my_offset = int(now.utcoffset().total_seconds() // 60)
    for att in res["attendees"]:
        wh = att.get("working_hours") or {}
        offset = wh.get("utc_offset")
        if offset is not None and offset != my_offset:
            diff = (offset - my_offset) / 60
            tz_shifts[att["email"].lower()] = "{:+g} ч".format(diff)

    if people:
        try:
            rooms = [r for rl in worker.rooms() for r in rl.get("rooms") or []][:12]
            if rooms:
                fb = worker.free_busy([r["email"] for r in rooms],
                                      parse_iso(slots[0]["start"]), parse_iso(slots[-1]["end"]))
                for slot in slots:
                    st, en = parse_iso(slot["start"]), parse_iso(slot["end"])
                    for room in rooms:
                        info = fb.get(room["email"])
                        if info is not None and "error" not in info and not any(
                            b.get("busy_type") != "Free" and parse_iso(b["start"]) < en and parse_iso(b["end"]) > st
                            for b in info.get("blocks") or []
                        ):
                            slot.update(room=room["email"], room_name=room["name"])
                            break
        except Exception:  # noqa: BLE001 — переговорная необязательна
            pass

    enriched_people = [
        {"email": p["email"], "name": p["name"], "tz": tz_shifts.get(p["email"].lower(), "")}
        for p in people
    ]
    tz_note = " с учётом часового пояса" if tz_shifts else ""
    room_note = " и подобрал свободную переговорную" if any(slot.get("room") for slot in slots) else ""
    reply_text = (
        "Подобрал свободное время в вашем календаре:"
        if is_focus or not people
        else "Нашёл ближайшее общее окно{}{} — проверьте черновик перед отправкой:".format(tz_note, room_note)
    )
    payload = {
        "subject": topic[:255],
        "duration": duration,
        "slots": slots[:3],
        "selected_slot": 0,
        "attendees": enriched_people,
        "online": bool(people and worker.db.settings()["jazz_link"]),
        "free_busy": "Busy",
        "committed": False,
        "event_id": None,
    }
    return worker.db.add_chat_message("assistant", "draft", reply_text, payload)


def handle_chat(worker, text: str, mentions: List[dict] = ()) -> dict:
    """Принимает сообщение пользователя, сохраняет в историю и формирует ответ ассистента.

    mentions — люди, выбранные в поле ввода через «/Фамилия» или «/адрес»: [{email, name, label}].
    """
    clean = (text or "").strip()[:2000]
    if not clean:
        raise ValueError("Пустое сообщение")
    mentions = list(mentions or [])
    payload = {"mentions": [{"email": m["email"], "name": m.get("name") or m["email"]} for m in mentions]} if mentions else None
    user_msg = worker.db.add_chat_message("user", "text", clean, payload)
    for m in mentions:
        worker.db.contact_used(m["email"], m.get("name") or "")
    tz = local_tz()
    now = datetime.now(tz)

    # 0. Ответ на встречи: «отклони синк завтра», «отклони всё необязательное» -> карточка с подтверждением
    if replies.wants(clean):
        context = transcript(day_history(worker, now, user_msg["id"])[-6:])
        head, card = replies.build_card(worker, clean, mentions, now, context)
        bot_msg = worker.db.add_chat_message("assistant", "respond" if card else "text", head, card)
        return {"user": user_msg, "reply": bot_msg}

    # 1. Создание встречи / фокус-блока -> карточка черновика (Preview-Before-Commit)
    if SCHEDULE_RE.search(clean) or (mentions and re.search(r"встреч|созвон|окн|время", _norm(clean))):
        context = transcript(day_history(worker, now, user_msg["id"])[-6:])
        bot_msg = _build_draft_reply(worker, clean, now, mentions, context)
        return {"user": user_msg, "reply": bot_msg}

    # 2. Аудит нагрузки недели
    if AUDIT_RE.search(clean):
        stats = week_audit(worker, now)
        advice = (
            "Нагрузка высокая ({}% рабочего времени). Рекомендую забронировать 1–2 защитных блока фокус-времени."
            if stats["load_pct"] >= 50
            else "Баланс встреч комфортный ({}% рабочего времени) — остаётся {} ч на спокойную работу.".format(
                stats["load_pct"], stats["focus_hours"])
        )
        reply_text = (
            "Аудит текущей рабочей недели: всего {} {} ({} ч), из них {} регулярных. "
            "Самый плотный день — {} ({} ч). {}"
        ).format(
            stats["meetings_count"],
            _plural(stats["meetings_count"], "встреча", "встречи", "встреч"),
            stats["total_hours"], stats["recurring_count"],
            stats["busiest_day"].lower(), stats["busiest_hours"], advice,
        )
        bot_msg = worker.db.add_chat_message("assistant", "audit", reply_text, stats)
        return {"user": user_msg, "reply": bot_msg}

    # 3. Свободные окна сегодня / завтра
    if FREE_RE.search(clean):
        is_tmr = "завтра" in _norm(clean)
        target = now + timedelta(days=1 if is_tmr else 0)
        ds, de = _day_bounds(target)
        s = worker.db.settings()
        wh = worker.my_hours()
        evs = worker.events(ds, de)
        wins = _free_windows(evs, ds, wh.get("start") or s["work_start"], wh.get("end") or s["work_end"],
                             ds if is_tmr else now) if target.weekday() in wh["days"] else []
        day_word = "завтра ({})".format(WD_SHORT[target.weekday()]) if is_tmr else "сегодня"
        if not wins:
            txt = "Свободных окон от 30 минут {} в рабочие часы не осталось.".format(day_word)
        else:
            win_str = ", ".join("{}–{} ({} мин)".format(_hhmm(a), _hhmm(b), int((b - a).total_seconds() // 60)) for a, b in wins[:5])
            txt = "Свободные окна {}: {}. Напишите «Забронируй фокус-время» или с кем поставить встречу.".format(day_word, win_str)
        bot_msg = worker.db.add_chat_message("assistant", "text", txt)
        return {"user": user_msg, "reply": bot_msg}

    # 4. Справка по возможностям
    if HELP_RE.search(clean):
        txt = (
            "Я умею:\n"
            "• Назначать встречи и подбирать общие окна + переговорную: «Поставь завтра 45 минут с Петровой после обеда обсудить релиз»\n"
            "• Бронировать личное время: «Забронируй фокус-время завтра на 1.5 часа»\n"
            "• Делать саммари входящих приглашений и разбирать конфликты прямо в ленте\n"
            "• Отвечать на встречи — с подтверждением: «Отклони завтрашний синк с /Петровой», «Отклони всё необязательное», "
            "«Отклони, что пересекается, и предложи другое время», «Ответь на приглашения по правилам категорий»\n"
            "• Отвечать на вопросы по расписанию: «Свободные окна завтра», «С кем встречи на этой неделе?», «Аудит нагрузки недели»."
        )
        bot_msg = worker.db.add_chat_message("assistant", "text", txt)
        return {"user": user_msg, "reply": bot_msg}

    # 5. Вопросы по расписанию (используем кэш БД + GigaCode если доступен, иначе точный поиск по кэшу)
    week_s = datetime.combine(now.date() - timedelta(days=now.weekday()), dtime(0, 0), tz)
    try:
        week_evs = [e for e in worker.events(week_s, week_s + timedelta(days=10)) if not e.get("cancelled")]
    except Exception:  # noqa: BLE001
        week_evs = []

    if worker.check_llm().get("ready"):
        lines = [
            "- {} {}–{}: «{}» (место: {}, орг: {})".format(
                parse_iso(e["start"]).astimezone(tz).strftime("%a %d.%m"),
                _hhmm(parse_iso(e["start"])), _hhmm(parse_iso(e["end"])),
                e.get("subject") or "без темы", e.get("location") or "—",
                e.get("organizer_name") or e.get("organizer") or "вы",
            )
            for e in week_evs[:40]
        ]
        who = "; ".join("{} <{}>".format(m.get("name") or "", m["email"]) for m in mentions)
        prompt = (
            "Сейчас {now}.\n"
            "Расписание пользователя на эту и следующую неделю (свежее, из календаря):\n{sched}\n\n"
            "{who}Вопрос пользователя: {q}\n"
            "Ответь кратко, точно и по-деловому на русском языке (2–4 предложения)."
        ).format(now=now.strftime("%Y-%m-%d %H:%M (%A)"), sched="\n".join(lines) or "(встреч нет)", q=clean,
                 who="Упомянуты: {}\n".format(who) if who else "")
        try:
            ans = (ask_with_context(worker, prompt, now, user_msg["id"]) or "").strip()
            if ans:
                bot_msg = worker.db.add_chat_message("assistant", "text", ans)
                _mark_seen(worker, bot_msg["id"])
                return {"user": user_msg, "reply": bot_msg}
        except Exception:  # noqa: BLE001
            pass

    # Детерминированный ответ по кэшу встреч (когда GigaCode выключен)
    q_words = [w for w in re.sub(r"[,.;!?«»\"]", " ", _norm(clean)).split()
               if len(w) >= 3 and w not in {"когда", "какие", "меня", "встречи", "встреча", "этой", "неделе", "сегодня", "завтра", "кем", "что", "есть", "расписании"}]
    target_evs = week_evs
    if "сегодня" in _norm(clean):
        ds, de = _day_bounds(now)
        target_evs = [e for e in week_evs if ds <= parse_iso(e["start"]).astimezone(tz) < de]
    elif "завтра" in _norm(clean):
        ds, de = _day_bounds(now + timedelta(days=1))
        target_evs = [e for e in week_evs if ds <= parse_iso(e["start"]).astimezone(tz) < de]
    if q_words:
        matched = [
            e for e in target_evs
            if any(w[:4] in _norm("{} {} {}".format(e.get("subject", ""), e.get("organizer_name", ""), e.get("location", ""))) for w in q_words)
        ]
    else:
        matched = target_evs

    if matched:
        items = [
            "• {}, {}–{} — «{}»{}".format(
                WD_SHORT[parse_iso(e["start"]).astimezone(tz).weekday()] + " " + parse_iso(e["start"]).astimezone(tz).strftime("%d.%m"),
                _hhmm(parse_iso(e["start"])), _hhmm(parse_iso(e["end"])),
                e.get("subject") or "(без темы)",
                " ({})".format(e["organizer_name"]) if e.get("organizer_name") else "",
            )
            for e in matched[:6]
        ]
        txt = "Нашёл в вашем календаре ({}):\n{}".format(len(matched), "\n".join(items))
    else:
        txt = (
            "По этому запросу подходящих встреч в ближайшие дни не нашёл. "
            "Чтобы создать встречу, напишите, например: «Поставь завтра 45 минут с Петровой после обеда»."
        )
    bot_msg = worker.db.add_chat_message("assistant", "text", txt)
    return {"user": user_msg, "reply": bot_msg}


def commit_draft(worker, message_id: int, slot_index: int = 0) -> dict:
    """Подтверждает карточку черновика в чате и создаёт реальную встречу в календаре."""
    with worker.assistant_lock:
        msg = worker.db.chat_message(message_id)
        if not msg or msg["kind"] != "draft":
            raise KeyError(message_id)
        p = dict(msg["payload"])
        if p.get("committed"):
            return {"message": msg}
        slots = p.get("slots") or []
        if not 0 <= slot_index < len(slots):
            raise ValueError("Выберите доступный слот")
        slot = slots[slot_index]
        start, end = parse_iso(slot["start"]), parse_iso(slot["end"])
        if start <= datetime.now(local_tz()):
            raise ValueError("Это время уже прошло. Подберите новое окно.")
        attendees = [a["email"] for a in p.get("attendees") or []]
        room = slot.get("room") or (p.get("room") if slot_index == 0 else "") or ""
        location = slot.get("room_name") or (p.get("room_name") if slot_index == 0 else "") or ""
        me = worker._call(lambda src: src.me())
        people = list(dict.fromkeys([me] + attendees + ([room] if room else [])))
        fb = {email.lower(): info for email, info in worker.free_busy(people, start, end).items()}
        for email in people:
            info = fb.get(email.lower())
            if info is None or "error" in info or any(
                block.get("busy_type") != "Free"
                and parse_iso(block["start"]) < end and start < parse_iso(block["end"])
                for block in info.get("blocks") or []
            ):
                raise ValueError("Время больше недоступно или занятость не удалось проверить. Подберите новое окно.")
        ev = worker.create_meeting(
            subject=p.get("subject") or "Встреча", start=start, end=end, attendees=attendees,
            room=room, location=location, online=bool(p.get("online")), free_busy=p.get("free_busy") or "Busy",
        )
        p.update(committed=True, selected_slot=slot_index, event_id=ev.get("id"), committed_slot=slot)
        updated = worker.db.update_chat_message(message_id, p)
        return {"message": updated, "event": ev}


def commit_replies(worker, message_id: int, choices: List[dict], message: Optional[str] = None) -> dict:
    """«Отправить ответы» в карточке: ответы на отмеченные встречи уходят организаторам."""
    with worker.assistant_lock:
        msg = worker.db.chat_message(message_id)
        if not msg or msg["kind"] != "respond":
            raise KeyError(message_id)
        if msg["payload"].get("committed"):
            return {"message": msg}
        payload = replies.commit(worker, dict(msg["payload"]), choices, message)
        return {"message": worker.db.update_chat_message(message_id, payload)}
