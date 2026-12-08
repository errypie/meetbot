"""Ссылка на видеовстречу: из места проведения, текста или HTML-описания приглашения.

Главный сервис — SberJazz (jazz.sberbank.ru и другие хосты jazz.*). Если Jazz нет, берётся ссылка Teams,
Zoom или Webex. Наружу — {"url", "kind", "label"}, label показывают вместо длинного адреса.
"""
from __future__ import annotations

import html
import re
from typing import Iterable, Optional

URL_RE = re.compile(r"https?://[^\s<>\"'«»]+", re.I)
TRAIL = ".,;:!?)]}>"
# (вид, подпись, хост) — порядок важен: Jazz первым
SERVICES = (
    ("jazz", "Jazz", re.compile(r"^(?:[\w-]+\.)*jazz\.[\w.-]+$|^(?:[\w-]+\.)*sberjazz\.[\w.-]+$", re.I)),
    ("teams", "Teams", re.compile(r"^teams\.(microsoft|live)\.com$|^(?:[\w-]+\.)*teams\.[\w.-]+$", re.I)),
    ("zoom", "Zoom", re.compile(r"^(?:[\w-]+\.)*zoom\.us$", re.I)),
    ("webex", "Webex", re.compile(r"^(?:[\w-]+\.)*webex\.com$", re.I)),
)
HREF_RE = re.compile(r"""href\s*=\s*["']([^"']+)["']""", re.I)
MAX_URL = 2000


def _urls(texts: Iterable[str]) -> Iterable[str]:
    for t in texts:
        if not t:
            continue
        t = html.unescape(t)
        for m in HREF_RE.finditer(t):
            yield m.group(1).strip()
        for m in URL_RE.finditer(t):
            yield m.group(0).rstrip(TRAIL)


def _kind(url: str) -> Optional[tuple]:
    m = re.match(r"^https?://([^/:?#]+)", url, re.I)
    if not m or len(url) > MAX_URL:
        return None
    host = m.group(1)
    for i, (kind, label, rx) in enumerate(SERVICES):
        if rx.match(host):
            return i, kind, label
    return None


def find(*texts: str) -> Optional[dict]:
    """Лучшая ссылка на видеовстречу среди текстов (место, текст, HTML) или None."""
    best = None
    for url in _urls(texts):
        k = _kind(url)
        if k and (best is None or k[0] < best[0]):
            best = (k[0], {"url": url, "kind": k[1], "label": k[2]})
            if k[0] == 0:
                break
    return best[1] if best else None


SERVICE_WORDS = {
    "jazz": re.compile(r"\b(?:sber\s*)?jazz\b|(?:сбер\s*)?джаз\w*", re.I),
    "teams": re.compile(r"\b(?:microsoft\s+)?teams(?:\s+meeting)?\b", re.I),
    "zoom": re.compile(r"\bzoom\b", re.I),
    "webex": re.compile(r"\bwebex\b", re.I),
}
MENTION_RE = re.compile(r"\b(?:sber)?jazz\b|джаз|\bteams\b|\bzoom\b|\bwebex\b", re.I)


def mentioned(text: str) -> bool:
    """В месте написано «Jazz» (или Teams, Zoom), а самой ссылки нет — она обычно в тексте приглашения."""
    return bool(text) and not URL_RE.search(text) and bool(MENTION_RE.search(text))


def tidy_location(location: str, link: Optional[dict]) -> str:
    """Место без длинного адреса ссылки: «https://jazz…/abc» → «Jazz», «К32 · 512; https://…» → «К32 · 512 · Jazz»."""
    if not location or not link:
        return location or ""
    rest = URL_RE.sub("", location)
    rest = SERVICE_WORDS.get(link["kind"], re.compile(r"(?!)")).sub("", rest)  # «К32 · 512 / JAZZ» → «К32 · 512»
    rest = re.sub(r"(\s*[;,|/·:-]\s*)+$|^(\s*[;,|/·:-]\s*)+", "", rest).strip(" ;,|/·:-")
    rest = re.sub(r"\s*([;,|/·])(\s*[;,|/·])+\s*", r" \1 ", rest)
    return "{} · {}".format(rest, link["label"]) if rest else link["label"]
