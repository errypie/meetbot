"""Категории встреч: как определять и что делать с приглашением.

Категория определяется правилами по порядку списка: категория Outlook, организатор (адрес или @домен),
слова в теме и тексте. Если правила ничего не нашли, а у категорий есть описание «когда выбирать»,
категорию выбирает модель. Цвет категории красит встречи в календаре.

Действие с приглашением зависит от того, свободно ли время:
- when_free: "" — ничего, accept — принять, accept_silent — принять без ответа, tentative — под вопросом;
- when_busy: "" — ничего, accept_silent — принять без ответа, tentative — под вопросом, decline — отклонить,
  propose — отклонить и предложить ближайшее общее свободное окно.
mode: suggest — ассистент предлагает, отправляет человек; auto — ответ уходит сам.
message — комментарий организатору, когда время занято. В нём можно писать переменные: {организатор}, {имя},
{тема}, {когда}, {новое_время} — их значения берутся из приглашения (см. VARIABLES и render).
"""
from __future__ import annotations

import json
import re
from typing import Dict, Iterable, List, Optional, Tuple

from .slots import local_tz, parse_iso

WHEN_FREE = ("", "accept", "accept_silent", "tentative")
WHEN_BUSY = ("", "accept_silent", "tentative", "decline", "propose")
MODES = ("suggest", "auto")
MAX_CATEGORIES = 30
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
ACTION_TEXT = {"accept": "принять", "accept_silent": "принять без ответа", "tentative": "под вопросом",
               "decline": "отклонить", "propose": "отклонить и предложить другое время"}

# Переменные комментария организатору: (имя, что подставится)
VARIABLES = [
    ("организатор", "ФИО организатора"),
    ("имя", "имя организатора"),
    ("тема", "тема встречи"),
    ("когда", "день и время встречи"),
    ("новое_время", "время, которое предлагаете вместо этого"),
]
VAR_NAMES = {v for v, _ in VARIABLES}
VAR_RE = re.compile(r"\{([^{}\s]{1,30})\}")
WD = ("пн", "вт", "ср", "чт", "пт", "сб", "вс")
MONTHS = ("января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября",
          "ноября", "декабря")

DEFAULT_CATEGORIES = [
    {"name": "Общебанковское", "color": "#8e8e93", "outlook": ["Общебанковское"],
     "words": ["общебанковск", "всем сотрудникам"], "organizers": [], "prompt": "",
     "when_free": "", "when_busy": "", "mode": "suggest", "message": ""},
    {"name": "Релизы и ПСИ", "color": "#5856d6", "outlook": ["Релиз"], "words": ["релиз", "ПСИ", "приёмка", "приемка"],
     "organizers": [], "prompt": "Приёмка, ПСИ, выкатка и планирование релизов.",
     "when_free": "accept", "when_busy": "propose", "mode": "suggest",
     "message": "Это время у меня занято. Предлагаю другое — выбрал окно, когда свободны все участники."},
    {"name": "Инциденты", "color": "#c41e3a", "outlook": [], "words": ["INC-", "инцидент", "авария"],
     "organizers": [], "prompt": "Разборы инцидентов и аварий.",
     "when_free": "accept", "when_busy": "tentative", "mode": "suggest", "message": ""},
    {"name": "Необязательные", "color": "#34c759", "outlook": [], "words": ["по желанию", "завтрак", "митап", "неформальн"],
     "organizers": [], "prompt": "Неформальные встречи и мероприятия по желанию.",
     "when_free": "tentative", "when_busy": "decline", "mode": "suggest",
     "message": "Спасибо за приглашение! В это время не смогу."},
]


def _words(raw, limit: int = 30, size: int = 80) -> List[str]:
    if isinstance(raw, str):
        raw = raw.replace("\n", ",").split(",")
    if not isinstance(raw, list):
        return []
    out = []
    for x in raw:
        w = str(x).strip()[:size]
        if w and w.lower() not in (o.lower() for o in out):
            out.append(w)
    return out[:limit]


def clean(raw) -> List[dict]:
    """Проверенный список категорий. Ошибка — ValueError с понятным текстом."""
    if not isinstance(raw, list):
        raise ValueError("Категории — список")
    if len(raw) > MAX_CATEGORIES:
        raise ValueError("Не больше {} категорий".format(MAX_CATEGORIES))
    out, names = [], set()
    for c in raw:
        if not isinstance(c, dict):
            raise ValueError("Категория — объект")
        name = str(c.get("name") or "").strip()[:60]
        if not name:
            raise ValueError("У категории нужно название")
        if name.lower() in names:
            raise ValueError("Категория «{}» повторяется".format(name))
        names.add(name.lower())
        color = str(c.get("color") or "#0070eb").strip()
        if not COLOR_RE.match(color):
            raise ValueError("Цвет категории «{}» — в виде #rrggbb".format(name))
        when_free, when_busy = str(c.get("when_free") or ""), str(c.get("when_busy") or "")
        mode = str(c.get("mode") or "suggest")
        if when_free not in WHEN_FREE or when_busy not in WHEN_BUSY or mode not in MODES:
            raise ValueError("Неизвестное действие у категории «{}»".format(name))
        organizers = [o.lower() for o in _words(c.get("organizers"), 50, 120)]
        for o in organizers:
            if not re.fullmatch(r"[^@\s]+@[^@\s]+|@[^@\s]+", o):
                raise ValueError("Организатор «{}» у «{}»: адрес почты или @домен".format(o, name))
        out.append({"name": name, "color": color.lower(), "outlook": _words(c.get("outlook"), 20, 60),
                    "words": _words(c.get("words")), "organizers": organizers,
                    "prompt": str(c.get("prompt") or "").strip()[:2000],
                    "when_free": when_free, "when_busy": when_busy, "mode": mode,
                    "message": str(c.get("message") or "").strip()[:4000]})
    return out


def check_vars(cats: List[dict]) -> None:
    """Неизвестная переменная в комментарии ушла бы организатору как есть — не сохраняем такое."""
    for c in cats:
        bad = [v for v in VAR_RE.findall(c["message"]) if v not in VAR_NAMES]
        if bad:
            raise ValueError("В комментарии категории «{}» неизвестная переменная {{{}}}. Можно: {}".format(
                c["name"], bad[0], ", ".join("{" + v + "}" for v, _ in VARIABLES)))


def loose(raw) -> List[dict]:
    """Черновик категорий со страницы редактора: без строгих проверок (название может быть пустым,
    ещё не дописанный адрес организатора не мешает), но в том же виде, что после clean()."""
    out = []
    for c in (raw if isinstance(raw, list) else [])[:MAX_CATEGORIES]:
        if not isinstance(c, dict):
            continue
        color = str(c.get("color") or "")
        when_free, when_busy, mode = str(c.get("when_free") or ""), str(c.get("when_busy") or ""), str(c.get("mode") or "")
        out.append({"name": str(c.get("name") or "").strip()[:60], "color": color if COLOR_RE.match(color) else "#0070eb",
                    "outlook": _words(c.get("outlook"), 20, 60), "words": _words(c.get("words")),
                    "organizers": [o.lower() for o in _words(c.get("organizers"), 50, 120)],
                    "prompt": str(c.get("prompt") or "").strip()[:2000],
                    "when_free": when_free if when_free in WHEN_FREE else "",
                    "when_busy": when_busy if when_busy in WHEN_BUSY else "",
                    "mode": mode if mode in MODES else "suggest", "message": str(c.get("message") or "").strip()[:4000]})
    return out


# --- определение категории -----------------------------------------------------
def _text(item: dict) -> str:
    return "{}\n{}".format(item.get("subject") or "", (item.get("body") or "")[:5000]).lower()


def hits(cat: dict, item: dict) -> Iterable[Tuple[str, str, str]]:
    """Все правила категории, под которые подходит встреча: (поле, значение правила, объяснение)."""
    outlook = {c.lower() for c in item.get("categories") or []}
    for c in cat["outlook"]:
        if c.lower() in outlook:
            yield "outlook", c, "категория Outlook «{}»".format(c)
    org = (item.get("organizer") or "").lower()
    if org:
        for o in cat["organizers"]:
            if org == o or (o.startswith("@") and org.endswith(o)):
                yield "organizers", o, "организатор {}".format(o)
    text = _text(item)
    for w in cat["words"]:
        if w.lower() in text:
            yield "words", w, "в тексте «{}»".format(w)


def match(cat: dict, item: dict) -> Optional[str]:
    """Почему встреча подходит под категорию по правилам, или None."""
    return next((why for _, _, why in hits(cat, item)), None)


def explain(cats: List[dict], items: List[dict]) -> Tuple[List[dict], List[Dict[str, Dict[str, int]]]]:
    """Для страницы категорий: куда попадает каждая встреча и что ещё подошло бы; сколько встреч находит
    каждое правило (без учёта порядка — чтобы было видно и правило, которое «перехватили» выше)."""
    counts: List[Dict[str, Dict[str, int]]] = [{"outlook": {}, "organizers": {}, "words": {}} for _ in cats]
    rows = []
    for it in items:
        found = []
        for i, cat in enumerate(cats):
            why = None
            for field, value, text in hits(cat, it):
                counts[i][field][value] = counts[i][field].get(value, 0) + 1
                why = why or text
            if why:
                found.append({"index": i, "why": why})
        rows.append(dict(it, category=found[0]["index"] if found else None, why=found[0]["why"] if found else "",
                         also=found[1:]))
    return rows, counts


def classify(cats: List[dict], item: dict) -> Tuple[Optional[dict], str]:
    for cat in cats:
        why = match(cat, item)
        if why:
            return cat, why
    return None, ""


def llm_prompt(cats: List[dict], item: dict) -> Optional[str]:
    """Промпт для модели, если правила не помогли. None — описаний «когда выбирать» нет."""
    described = [c for c in cats if c["prompt"]]
    if not described:
        return None
    lines = "\n".join("- {}: {}".format(c["name"], c["prompt"]) for c in described)
    return ("Отнеси приглашение на встречу к одной из категорий или ни к одной.\n\nКатегории:\n{cats}\n\n"
            "Приглашение:\nТема: {subject}\nОрганизатор: {org}\nТекст:\n{body}\n\n"
            'Ответь только JSON: {{"category": "<название категории или none>"}}').format(
        cats=lines, subject=item.get("subject") or "", org=item.get("organizer_name") or item.get("organizer") or "",
        body=(item.get("body") or "")[:3000])


def parse_llm(text: str, cats: List[dict]) -> Optional[dict]:
    m = re.search(r"\{.*\}", text or "", re.S)
    try:
        name = str(json.loads(m.group(0)).get("category") or "") if m else ""
    except ValueError:
        name = ""
    name = name.strip().lower()
    return next((c for c in cats if c["name"].lower() == name and c["prompt"]), None)


# --- решение по приглашению -----------------------------------------------------
def _span(start: str, end: str) -> str:
    s, e = parse_iso(start).astimezone(local_tz()), parse_iso(end).astimezone(local_tz())
    return "{} {} {}, {}–{}".format(WD[s.weekday()], s.day, MONTHS[s.month - 1], s.strftime("%H:%M"), e.strftime("%H:%M"))


def first_name(name: str) -> str:
    """«Петрова Анна Викторовна» → «Анна»: в Exchange банка имя записано «Фамилия Имя Отчество»."""
    parts = (name or "").split()
    return parts[1] if len(parts) >= 2 and "@" not in name else (name or "")


def render(message: str, item: dict, proposed: Optional[dict] = None) -> str:
    """Комментарий организатору с подставленными переменными."""
    if not message or "{" not in message:
        return message or ""
    who = item.get("organizer_name") or item.get("organizer") or ""
    values = {"организатор": who, "имя": first_name(who), "тема": item.get("subject") or "",
              "когда": _span(item["start"], item["end"]) if item.get("start") and item.get("end") else "",
              "новое_время": _span(proposed["start"], proposed["end"]) if proposed else ""}
    text = VAR_RE.sub(lambda m: values.get(m.group(1), m.group(0)), message)
    return re.sub(r"[ \t]{2,}", " ", re.sub(r" +([,.!?:;])", r"\1", text)).strip()


def decide(cat: Optional[dict], busy: bool, slot: Optional[dict], allow_new_time: bool = True,
           item: Optional[dict] = None) -> Optional[dict]:
    """Что сделать с приглашением по правилам категории; None — категория ничего не делает."""
    if not cat:
        return None
    action = cat["when_busy"] if busy else cat["when_free"]
    if not action:
        return None
    proposed = None
    send = True
    label = action
    if action == "accept_silent":
        action = "accept"
        send = False
    elif action == "propose":
        if slot and allow_new_time:
            proposed = {"start": slot["start"], "end": slot["end"]}
        action = "decline"
        label = "propose" if proposed else "decline"
    reason = "{}: время {} — {}".format(cat["name"], "занято" if busy else "свободно", ACTION_TEXT[label])
    message = render(cat["message"], item or {}, proposed) if (busy and send) else ""
    return {"answer": action, "send": send, "proposed": proposed, "message": message,
            "auto": cat["mode"] == "auto", "reason": reason}


def paint(cats: List[dict], events: List[dict]) -> List[dict]:
    """Встречам — категория и цвет по правилам (без модели: календарь должен открываться быстро)."""
    for e in events:
        cat, _ = classify(cats, e)
        e["category"] = cat["name"] if cat else None
        e["color"] = cat["color"] if cat else None
    return events
