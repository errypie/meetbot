"""Категории встреч: как определять и что делать с приглашением.

Категория определяется правилами по порядку списка: категория Outlook, организатор (адрес или @домен),
слова в теме и тексте. Если правила ничего не нашли, а у категорий есть описание «когда выбирать»,
категорию выбирает модель. Цвет категории красит встречи в календаре.

Действие с приглашением зависит от того, свободно ли время:
- when_free: "" — ничего, accept — принять, accept_silent — принять без ответа, tentative — под вопросом;
- when_busy: "" — ничего, accept_silent — принять без ответа, tentative — под вопросом, decline — отклонить,
  propose — отклонить и предложить ближайшее общее свободное окно.
mode: suggest — ассистент предлагает, отправляет человек; auto — ответ уходит сам.
message — комментарий организатору, когда время занято.
"""
from __future__ import annotations

import json
import re
from typing import List, Optional, Tuple

WHEN_FREE = ("", "accept", "accept_silent", "tentative")
WHEN_BUSY = ("", "accept_silent", "tentative", "decline", "propose")
MODES = ("suggest", "auto")
MAX_CATEGORIES = 30
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
ACTION_TEXT = {"accept": "принять", "accept_silent": "принять без ответа", "tentative": "под вопросом",
               "decline": "отклонить", "propose": "отклонить и предложить другое время"}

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


# --- определение категории -----------------------------------------------------
def _text(item: dict) -> str:
    return "{}\n{}".format(item.get("subject") or "", (item.get("body") or "")[:5000]).lower()


def match(cat: dict, item: dict) -> Optional[str]:
    """Почему встреча подходит под категорию по правилам, или None."""
    outlook = {c.lower() for c in item.get("categories") or []}
    for c in cat["outlook"]:
        if c.lower() in outlook:
            return "категория Outlook «{}»".format(c)
    org = (item.get("organizer") or "").lower()
    if org:
        for o in cat["organizers"]:
            if org == o or (o.startswith("@") and org.endswith(o)):
                return "организатор {}".format(o)
    text = _text(item)
    for w in cat["words"]:
        if w.lower() in text:
            return "в тексте «{}»".format(w)
    return None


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
def decide(cat: Optional[dict], busy: bool, slot: Optional[dict], allow_new_time: bool = True) -> Optional[dict]:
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
    return {"answer": action, "send": send, "proposed": proposed, "message": cat["message"] if (busy and send) else "",
            "auto": cat["mode"] == "auto", "reason": reason}


def paint(cats: List[dict], events: List[dict]) -> List[dict]:
    """Встречам — категория и цвет по правилам (без модели: календарь должен открываться быстро)."""
    for e in events:
        cat, _ = classify(cats, e)
        e["category"] = cat["name"] if cat else None
        e["color"] = cat["color"] if cat else None
    return events
