"""Клиент модели для логики ассистента: GigaCode встроен в meetbot (``meetbot/gigacode.py``).

Запросы — в формате OpenAI ``chat/completions``. Отдельный прокси, gigacode-serve и CLI не нужны.
Ассистент вызывает ``complete(prompt, system, history=[...])`` или ``chat({...})`` — тело и ответ OpenAI.
"""
from __future__ import annotations

import time
from typing import List, Optional

from .gigacode import GigaCode, GigaCodeError


class LLMError(RuntimeError):
    pass


class LLMClient:
    def __init__(self, gigacode: GigaCode, model: str = "", timeout: float = 120):
        self.gigacode = gigacode
        self.model = model
        self.timeout = timeout

    def chat(self, body: dict, *, timeout: Optional[float] = None) -> dict:
        """OpenAI ``chat/completions``: ``{"messages": [...], ...}`` → ответ как есть."""
        body = dict(body)
        body.setdefault("model", self.model or "default")
        try:
            return self.gigacode.chat(body, timeout=timeout or self.timeout)
        except GigaCodeError as e:
            raise LLMError(_with_login(e, self.gigacode)) from None

    def complete(self, prompt: str, system: str = "", *, timeout: Optional[float] = None,
                 history: Optional[List[dict]] = None) -> str:
        """Текст ответа модели. history — прошлые реплики [{role: user|assistant, content}]."""
        history = [{"role": m["role"], "content": m["content"]} for m in history or []
                   if m.get("role") in ("user", "assistant") and m.get("content")]
        messages = ([{"role": "system", "content": system}] if system else []) + history + \
                   [{"role": "user", "content": prompt}]
        data = self.chat({"messages": messages}, timeout=timeout)
        try:
            return data["choices"][0]["message"]["content"] or ""
        except (KeyError, IndexError, TypeError):
            raise LLMError("В ответе модели нет choices[0].message.content") from None

    def check(self) -> dict:
        """Готов ли вход, без запроса к модели: токен и каталог моделей."""
        started = time.time()
        error = None
        try:
            self.gigacode.token()
            self.gigacode.config()
        except GigaCodeError as e:
            error = str(e)
        st = self.gigacode.status()
        return {"state": st["state"], "ready": st["state"] == "ready" and not error,
                "reachable": st["state"] in ("ready", "needs_login"), "base": st["base"], "login": st["login"],
                "model": self.model or None, "models": st["models"], "login_url": st["login_url"],
                "seconds_left": st["seconds_left"], "error": error,
                "latency_ms": int((time.time() - started) * 1000)}


def _with_login(e: GigaCodeError, gc: GigaCode) -> str:
    url = gc.login_url() if e.needs_login else None
    return "{}. Войдите: {}".format(e, url) if url else str(e)


def transcript(history: List[dict]) -> str:
    """Реплики одним текстом: «Пользователь: …» / «Ассистент: …»."""
    who = {"user": "Пользователь", "assistant": "Ассистент"}
    return "\n".join("{}: {}".format(who.get(m.get("role"), m.get("role")), m.get("content") or "") for m in history)
