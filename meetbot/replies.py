"""Ответы на встречи из чата: «отклони синк с /Петровой завтра», «отклони всё необязательное»,
«отклони, что пересекается», «ответь по правилам категорий».

Ассистент ничего не отправляет сам: находит встречи (приглашения из почты и встречи в календаре на две недели
вперёд), предлагает ответ каждой и показывает карточку — ответы уходят только после «Отправить ответы».
По правилам категорий ответ берётся из решения категории (то же, что видно в карточке приглашения).
"""
from __future__ import annotations

import json
import re
from datetime import date, datetime, time as dtime, timedelta
from typing import Dict, List, Optional, Sequence, Tuple

from . import categories as cats_mod
from .exchange import CalendarError
from .slots import conflicts, local_tz, parse_iso

# Команда ответить на встречу. Проверяется раньше «поставь встречу»: «отклони созвон» — это ответ, не новая встреча.
RESPOND_RE = re.compile(
    r"(?<![а-я])(отклон\w*|откаж\w*|не\s+пойду|не\s+смогу\s+(?:прийти|быть|участвовать)|прими(?:те)?(?![а-я])|"
    r"согласись|ответь\s+(?:на\s+)?(?:приглаш\w*|встреч\w*|по\s+правил\w*|по\s+категори\w*)|разбери\s+приглаш\w*)")
CHOICES = ("decline", "decline_silent", "propose", "tentative", "accept", "accept_silent")
CHOICE_ANSWER = {"decline": ("decline", True), "decline_silent": ("decline", False), "propose": ("decline", True),
                 "tentative": ("tentative", True), "accept": ("accept", True), "accept_silent": ("accept", False)}
MAX_ITEMS = 15
MAX_PROPOSE = 5  # подбор общего окна — запрос занятости участников; не больше стольких встреч за раз
WEEKDAYS = (("понедельник", 0), ("вторник", 1), ("сред", 2), ("четверг", 3), ("пятниц", 4), ("суббот", 5),
            ("воскресен", 6))
MONTHS = ("январ", "феврал", "март", "апрел", "ма", "июн", "июл", "август", "сентябр", "октябр", "ноябр", "декабр")
STOP = set("""
отклони отклонить отклоните отклоняй откажись откажи отказаться откажитесь прими примите принять согласись ответь
ответить разбери встречу встречи встреча встреч встречах встрече созвон созвоны приглашение приглашения приглашений
все всё всех весь эти это этой этих этот мою мои мой мне меня них нее неё его ему им их она они оба обе
пожалуйста плиз сегодня завтра послезавтра неделе недели неделю следующей следующую текущей этой которые которая
который что чтобы пересекаются пересекается пересечения пересечением конфликт конфликтуют накладываются наложились
после раньше позже утром вечером днём днем обед обеда правилам правила категориям категории ответа без предложи
предложить другое другой время окно слот вопросом вопрос пойду смогу прийти быть участвовать нужно надо можно давай
сразу тоже также ещё еще только ними нему ней всем""".split())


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


def wants(text: str) -> bool:
    return bool(RESPOND_RE.search(_norm(text)))


# --- что ответить --------------------------------------------------------------------
def _answer(t: str) -> Tuple[str, bool]:
    """(ответ, отправлять ли организатору). rules — у каждой встречи ответ из правил её категории."""
    silent = bool(re.search(r"без\s+ответа|не\s+отвечай|молча|не\s+отправля", t))
    if re.search(r"по\s+(?:правил|категори)|как\s+(?:в|по)\s+правил|разбери\s+приглаш", t):
        return "rules", not silent
    if re.search(r"под\s+вопрос|предварительн|может\s+быть\s+приду", t):
        return "tentative", not silent
    if re.search(r"(?<![а-я])(прими|примите|согласись|принять)(?![а-я])", t) and not re.search(r"отклон|откаж", t):
        return "accept", not silent
    if re.search(r"предлож\w*\s+(?:им\s+)?(?:друг\w*\s+|нов\w*\s+)?(?:время|окно|слот)|перенест|перенеси", t):
        return "propose", True
    return "decline", not silent


def _comment(text: str) -> Tuple[str, str]:
    """(текст команды без комментария, комментарий организатору)."""
    m = re.search(r"(?:с\s+комментари\w*|комментари\w*|напиши(?:\s+(?:им|ему|ей|организатору))?(?:\s*,?\s*что)?|"
                  r"сообщи(?:\s+(?:им|ему|ей|организатору))?(?:\s*,?\s*что)?|с\s+текстом|причина)\s*[:—-]?\s*(.+)$",
                  text, re.I | re.S)
    if not m:
        return text, ""
    comment = m.group(1).strip().strip("«»\"' ")
    if comment:
        comment = comment[0].upper() + comment[1:]
    return text[:m.start()], comment[:1000]


# --- какие встречи -------------------------------------------------------------------
def _dates(t: str, now: datetime) -> Optional[set]:
    today = now.astimezone(local_tz()).date()

    def word(w: str) -> bool:  # «завтра», «завтрашний» — да; «завтрак» — нет
        return bool(re.search(r"(?<![а-я])" + w + r"(?:ш[а-я]*)?(?![а-я])", t))
    if word("послезавтра"):
        return {today + timedelta(days=2)}
    if word("завтра"):
        return {today + timedelta(days=1)}
    if word("сегодня"):
        return {today}
    if re.search(r"следующ\w*\s+недел", t):
        start = today + timedelta(days=7 - today.weekday())
        return {start + timedelta(days=i) for i in range(7)}
    if re.search(r"(?:эт\w*|текущ\w*)\s+недел", t):
        return {today + timedelta(days=i) for i in range(7 - today.weekday())}
    m = re.search(r"(?<!\d)(\d{1,2})\.(\d{1,2})(?![\d.:])", t)
    if m:
        try:
            d = date(today.year, int(m.group(2)), int(m.group(1)))
            return {d if d >= today - timedelta(days=1) else d.replace(year=today.year + 1)}
        except ValueError:
            pass
    m = re.search(r"(?<!\d)(\d{1,2})\s+(" + "|".join(MONTHS) + r")\w*", t)
    if m:
        try:
            d = date(today.year, MONTHS.index(m.group(2)) + 1, int(m.group(1)))
            return {d if d >= today - timedelta(days=1) else d.replace(year=today.year + 1)}
        except ValueError:
            pass
    for word, wd in WEEKDAYS:
        if re.search(r"(?<![а-я])" + word, t):
            return {today + timedelta(days=(wd - today.weekday()) % 7)}
    return None


def _times(t: str) -> Tuple[Optional[dtime], Optional[dtime], Optional[dtime]]:
    """(ровно в, после, до) — время начала встречи."""
    def tm(m):
        h, mi = int(m.group(1)), int(m.group(2) or 0)
        return dtime(h, mi) if h <= 23 and mi <= 59 else None
    at = re.search(r"(?<![а-я])в\s+(\d{1,2})(?:[:.](\d{2}))?(?![\d.:])", t)
    after = re.search(r"(?:после|позже|с)\s+(\d{1,2})(?:[:.](\d{2}))?(?![\d.:])", t)
    before = re.search(r"(?:до|раньше)\s+(\d{1,2})(?:[:.](\d{2}))?(?![\d.:])", t)
    return (tm(at) if at else None), (tm(after) if after else None), (tm(before) if before else None)


def candidates(worker, now: datetime) -> List[dict]:
    """Приглашения без ответа и встречи, где я участник, — на две недели вперёд."""
    out, linked = [], set()
    try:
        invites = worker.invites()
    except CalendarError:
        invites = worker.db.invites()
    for inv in invites:
        if inv["status"] == "done" or inv["kind"] != "request" or not inv.get("start") \
                or parse_iso(inv["end"]) <= now:
            continue
        linked.add(inv.get("calendar_id"))
        out.append({
            "kind": "invite", "invite_id": inv["id"], "event_id": inv.get("calendar_id"),
            "subject": inv.get("subject") or "", "start": inv["start"], "end": inv["end"],
            "organizer": inv.get("organizer") or "", "organizer_name": inv.get("organizer_name") or "",
            "people": [(p.get("email") or "").lower() for p in (inv.get("required") or []) + (inv.get("optional") or [])],
            "category": inv.get("category"), "category_color": inv.get("category_color"),
            "decision": inv.get("decision"), "conflicts": inv.get("conflicts") or [],
            "allow_new_time": inv.get("allow_new_time") is not False, "my_response": inv.get("my_response")})
    try:
        events = worker.events(now, now + timedelta(days=14))
    except CalendarError:
        events = []
    for e in events:
        if not e.get("is_meeting") or e.get("cancelled") or not e.get("id") or e["id"] in linked \
                or e.get("my_response") in ("Organizer", "Decline") or parse_iso(e["end"]) <= now:
            continue
        start, end = parse_iso(e["start"]), parse_iso(e["end"])
        out.append({
            "kind": "event", "invite_id": None, "event_id": e["id"], "subject": e.get("subject") or "",
            "start": e["start"], "end": e["end"], "organizer": e.get("organizer") or "",
            "organizer_name": e.get("organizer_name") or "", "people": [], "category": e.get("category"),
            "category_color": e.get("color"), "decision": None,
            "conflicts": conflicts(events, start, end, [e["id"]]), "allow_new_time": False,
            "my_response": e.get("my_response")})
    return sorted(out, key=lambda c: c["start"])


def select(worker, text: str, mentions: Sequence[dict], now: datetime, answer: str) -> Tuple[List[dict], bool, bool]:
    """(подходящие встречи, был ли в запросе хоть один признак, отметить ли сразу все).

    Все отмечаются, если просили «все» или выбрали группу: категория, пересечения, правила категорий."""
    t = _norm(text)
    found = candidates(worker, now)
    if answer == "accept":
        found = [c for c in found if c.get("my_response") != "Accept"]
    filters = False
    everything = bool(re.search(r"(?<![а-я])(все|всех|оба|обе)(?![а-я])", t))

    if answer == "rules":
        return [c for c in found if c.get("decision")], True, True
    phrase = re.search(r"[«\"]([^»\"]{3,})[»\"]", text)
    if phrase:
        filters = True
        found = [c for c in found if _norm(phrase.group(1)) in _norm(c["subject"])]
    used_words = set()
    for cat in worker.categories():
        stems = [w[:6] for w in _norm(cat["name"]).replace("и ", " ").split() if len(w) >= 4]
        if stems and all(s in t for s in stems[:1]):
            filters = True
            used_words.update(w for w in re.findall(r"[а-я]+", t) if any(w.startswith(s[:5]) for s in stems))
            found = [c for c in found if (c.get("category") or "").lower() == cat["name"].lower()]
            everything = True
            break
    if re.search(r"пересека|конфликт|наклад|занят\w*\s+время", t):
        filters = everything = True
        found = [c for c in found if c["conflicts"]]
    days = _dates(t, now)
    if days is not None:
        filters = True
        found = [c for c in found if parse_iso(c["start"]).astimezone(local_tz()).date() in days]
    at, after, before = _times(t)
    if at or after or before:
        filters = True

        def ok(c):
            st = parse_iso(c["start"]).astimezone(local_tz()).time().replace(second=0, microsecond=0)
            return (not at or st == at) and (not after or st >= after) and (not before or st < before)
        found = [c for c in found if ok(c)]
    emails = {m["email"].lower() for m in mentions}
    words = [w for w in re.sub(r"[^\w@.-]", " ", text).split() if w]
    for m in mentions:
        used_words.update(_norm(x) for x in (m.get("label") or "").split())
    people_words = [w for w in words if re.match(r"^[А-ЯЁ][а-яё]{3,}$", w) and _norm(w) not in STOP
                    and _norm(w) not in used_words and any(_same_name(w, part) for c in found
                                                          for part in c["organizer_name"].split())]
    if emails or people_words:
        filters = True
        used_words.update(_norm(w) for w in people_words)
        found = [c for c in found if (c["organizer"].lower() in emails or emails & set(c["people"]))
                 or any(_same_name(w, part) for w in people_words for part in c["organizer_name"].split())]
    subject_words = [w for w in (_norm(x) for x in re.findall(r"[A-Za-zА-Яа-яЁё0-9-]{4,}", text))
                     if w not in STOP and w not in used_words and not re.match(r"^(?:\d|(?:после)?завтра(?:ш[а-я]*)?$|сегодня(?:ш[а-я]*)?$)", w)
                     and not any(w.startswith(m) for m in MONTHS[:4] + MONTHS[5:])
                     and not any(w.startswith(d) for d, _ in WEEKDAYS)]
    if subject_words:
        hits = [c for c in found if any(w[:5] in _norm(c["subject"]) for w in subject_words)]
        if hits or not filters:
            filters = True
            found = hits
    return found[:MAX_ITEMS * 2], filters, everything


def _llm_pick(worker, text: str, pool: List[dict], context: str) -> List[dict]:
    """Признаки не сработали («ту, что с Омегой про API») — просим модель выбрать номера из списка."""
    if not pool or not worker.check_llm().get("ready"):
        return []
    lines = "\n".join("{}. «{}» {} {}–{}, организатор {}".format(
        i + 1, c["subject"], parse_iso(c["start"]).astimezone(local_tz()).strftime("%d.%m"),
        _hhmm(parse_iso(c["start"])), _hhmm(parse_iso(c["end"])), c["organizer_name"] or c["organizer"])
        for i, c in enumerate(pool[:30]))
    prompt = ("Пользователь просит ответить на встречи. Выбери из списка те, о которых он говорит.\n"
              "{ctx}Встречи:\n{lines}\n\nПросьба: {text}\n\n"
              'Верни ТОЛЬКО JSON: {{"ids": [номера]}}; если непонятно — {{"ids": []}}.').format(
        ctx="Сегодняшний разговор:\n{}\n\n".format(context[-2000:]) if context else "", lines=lines, text=text)
    try:
        raw = worker.llm(purpose="Ответ на встречи: какие встречи имел в виду").complete(prompt, timeout=15) or ""
        m = re.search(r"\{.*\}", raw, re.S)
        ids = json.loads(m.group(0)).get("ids") if m else []
        return [pool[i - 1] for i in ids if isinstance(i, int) and 1 <= i <= min(30, len(pool))]
    except Exception:  # noqa: BLE001
        return []


# --- карточка ------------------------------------------------------------------------
def _item(worker, c: dict, answer: str, send: bool, comment: str, selected: bool, cats: Dict[str, dict],
          propose_budget: List[int]) -> Optional[dict]:
    dec = c.get("decision") or {}
    proposed, note = None, ""
    if answer == "rules":
        choice = "propose" if dec.get("proposed") else dec.get("answer")
        if dec.get("answer") == "accept" and dec.get("send") is False:
            choice = "accept_silent"
        if choice not in CHOICES:
            return None
        proposed, message, note = dec.get("proposed"), dec.get("message") or "", dec.get("reason") or ""
    else:
        choice = answer if send else {"decline": "decline_silent", "accept": "accept_silent"}.get(answer, answer)
        cat = cats.get((c.get("category") or "").lower())
        if answer == "propose":
            if dec.get("proposed") and parse_iso(dec["proposed"]["start"]) > datetime.now(local_tz()):
                proposed = dec["proposed"]
            elif c["kind"] == "invite" and c["allow_new_time"] and propose_budget[0] > 0:
                propose_budget[0] -= 1
                raw = worker.db.invite(c["invite_id"])
                try:
                    proposed = worker._common_slot(raw, parse_iso(c["end"]) - parse_iso(c["start"])) if raw else None
                except CalendarError:
                    proposed = None
            if not proposed:
                choice = "decline"
                note = ("другое время можно предложить только на приглашение из почты" if c["kind"] == "event"
                        else "общего свободного окна не нашлось — просто отклонить")
        # текст категории — только если он про этот же ответ («Предлагаю другое…» не к простому отказу)
        message = comment or (cats_mod.render(cat["message"], c, proposed)
                              if cat and cat.get("when_busy") == choice else "")
        if not note and c["conflicts"]:
            note = "пересекается с «{}»".format(c["conflicts"][0].get("subject") or "занято")
    if proposed:
        proposed = {"start": proposed["start"], "end": proposed["end"]}
    if choice in ("decline_silent", "accept_silent"):
        message = ""
    return {"kind": c["kind"], "invite_id": c["invite_id"], "event_id": c["event_id"], "subject": c["subject"],
            "start": c["start"], "end": c["end"], "organizer_name": c["organizer_name"] or c["organizer"],
            "category": c.get("category"), "category_color": c.get("category_color"), "choice": choice,
            "proposed": proposed, "message": message, "note": note, "selected": selected, "done": False}


def _plural(n: int, one: str, few: str, many: str) -> str:
    if n % 10 == 1 and n % 100 != 11:
        return one
    if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14:
        return few
    return many


TITLE = {"decline": "Отклонить", "propose": "Отклонить и предложить время", "tentative": "Ответить «под вопросом»",
         "accept": "Принять", "rules": "Ответить по правилам категорий"}


def build_card(worker, text: str, mentions: Sequence[dict], now: datetime, context: str = "") -> Tuple[str, Optional[dict]]:
    """(текст ответа, карточка или None)."""
    body, comment = _comment(text)
    t = _norm(body)
    answer, send = _answer(_norm(text))
    found, filters, everything = select(worker, body, mentions, now, answer)
    if filters and not found:
        found = _llm_pick(worker, body, candidates(worker, now), context)
        everything = everything or len(found) > 1
    if answer == "rules" and not found:
        return ("Правила категорий сейчас ничего не предлагают: у открытых приглашений нет решения. "
                "Настройте действия в «Категориях» — «если занято: отклонить» и т. п."), None
    if not found:
        if filters:
            return ("Не нашёл такую встречу среди приглашений и встреч на две недели вперёд. Уточните тему, дату "
                    "или организатора: «отклони завтрашний синк с /Петровой»."), None
        found = [c for c in candidates(worker, now) if c["kind"] == "invite"][:8]
        if not found:
            return "Приглашений без ответа нет. Назовите встречу: тему, дату или организатора.", None
    elif not filters:  # «отклони встречу» без подробностей — выбор из приглашений без ответа
        found = [c for c in found if c["kind"] == "invite"][:8] or found[:8]
    cats = {c["name"].lower(): c for c in worker.categories()}
    budget = [MAX_PROPOSE]

    def marked(i: int) -> bool:  # без признаков — ничего не отмечаем; по признакам — ближайшую или все
        return len(found) == 1 or (filters and (everything or i == 0))
    items = [it for it in (_item(worker, c, answer, send, comment, marked(i), cats, budget)
                           for i, c in enumerate(found[:MAX_ITEMS])) if it]
    if not items:
        return "Нечего отправлять: подходящие встречи уже с ответом.", None
    n = len(items)
    head = "Нашёл {} {} — проверьте и подтвердите, ответы уйдут только после этого.".format(
        n, _plural(n, "встречу", "встречи", "встреч"))
    if filters and n > sum(1 for it in items if it["selected"]):
        head = "Нашёл {} {}: отметил ближайшую, остальные отметьте сами.".format(n, _plural(n, "встречу", "встречи", "встреч"))
    elif not filters:
        head = "Какую встречу? Отметьте нужные — ответ уйдёт после подтверждения."
    payload = {"answer": answer, "title": TITLE[answer], "message": comment, "items": items, "committed": False}
    return head, payload


def commit(worker, payload: dict, choices: List[dict], message: Optional[str]) -> dict:
    """Отправляет отмеченные ответы. Ошибка у одной встречи не мешает остальным; отправленные помечаются done."""
    items = payload.get("items") or []
    if not choices:
        raise ValueError("Отметьте хотя бы одну встречу")
    results = []
    for ch in choices:
        idx = ch.get("index")
        if not isinstance(idx, int) or isinstance(idx, bool) or not 0 <= idx < len(items):
            raise ValueError("Нет такой встречи в карточке")
        it = items[idx]
        if it.get("done"):
            continue
        choice = ch.get("choice") or it["choice"]
        if choice not in CHOICES:
            raise ValueError("choice: " + ", ".join(CHOICES))
        answer, send = CHOICE_ANSWER[choice]
        proposed = it.get("proposed") if choice == "propose" else None
        text = ""
        if send:
            text = (message if message is not None else it.get("message") or "").strip()
        try:
            if choice == "propose" and not proposed:
                raise ValueError("Для этой встречи нет предложенного времени")
            ps, pe = (parse_iso(proposed["start"]), parse_iso(proposed["end"])) if proposed else (None, None)
            if it["kind"] == "invite":
                current = worker.db.invite(it["invite_id"])
                if current and current["status"] == "done":
                    # карточка устарела: на приглашение уже ответили (в другой карточке, в календаре или правилом)
                    raise ValueError("Уже отвечено: {}".format(
                        {"accept": "принято", "tentative": "под вопросом", "decline": "отклонено"}.get(
                            (current.get("answered") or {}).get("answer"), "ответ отправлен")))
                worker.respond(it["invite_id"], answer, text, ps, pe, send=send)
            else:
                worker.respond_event(it["event_id"], answer, text, ps, pe, send=send)
            it.update(done=True, choice=choice, error=None, selected=True)
        except (CalendarError, ValueError, KeyError) as e:
            it.update(error=str(e) if not isinstance(e, KeyError) else "Приглашение не найдено", selected=True)
        results.append(idx)
    payload["committed"] = all(it.get("done") for it in items if it.get("selected"))
    return payload
