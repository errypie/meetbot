"""Клиент модели для логики ассистента: GigaCode встроен в meetbot (``meetbot/gigacode.py``).

Запросы — в формате OpenAI ``chat/completions``. Отдельный прокси, gigacode-serve и CLI не нужны.
Ассистент вызывает ``complete(prompt, system, history=[...])`` или ``chat({...})`` — тело и ответ OpenAI.
"""
from __future__ import annotations

import json
import time
from typing import Callable, List, Optional

from .gigacode import GigaCode, GigaCodeError


class LLMError(RuntimeError):
    pass


MAX_LOG_TEXT = 60_000  # столько символов ответа и сообщений попадает в журнал отладки


class LLMClient:
    def __init__(self, gigacode: GigaCode, model: str = "", timeout: float = 120, *,
                 purpose: str = "", title: str = "", log: Optional[Callable[..., int]] = None):
        """purpose — зачем запрос (видно на странице «Отладка»); log(kind, purpose, status, title, data, ms, model)."""
        self.gigacode = gigacode
        self.model = model
        self.timeout = timeout
        self.purpose = purpose
        self.title = title
        self.log = log
        self.last_log_id: Optional[int] = None

    def chat(self, body: dict, *, timeout: Optional[float] = None) -> dict:
        """OpenAI ``chat/completions``: ``{"messages": [...], ...}`` → ответ как есть."""
        body = dict(body)
        body.setdefault("model", self.model or "default")
        started = time.time()
        try:
            out = self.gigacode.chat(body, timeout=timeout or self.timeout)
        except GigaCodeError as e:
            msg = _with_login(e, self.gigacode)
            self._journal(body, None, msg, started)
            raise LLMError(msg) from None
        self._journal(body, out, None, started)
        return out

    def _journal(self, body: dict, out: Optional[dict], error: Optional[str], started: float) -> None:
        """Запрос и ответ — в журнал отладки. Журнал никогда не ломает сам запрос."""
        if not self.log:
            return
        try:
            messages = [{"role": m.get("role"), "content": _cut(m.get("content"))} for m in body.get("messages") or []]
            text = ""
            try:
                text = (out or {})["choices"][0]["message"]["content"] or ""
            except (KeyError, IndexError, TypeError):
                pass
            last_user = next((m["content"] for m in reversed(messages) if m["role"] == "user"), "")
            data = {"request": {"model": body.get("model"), "messages": messages,
                                "params": {k: v for k, v in body.items() if k not in ("messages", "model")}},
                    "response": _cut(text), "error": error,
                    "raw": _cut(json.dumps(out, ensure_ascii=False)) if out is not None else None,
                    "usage": (out or {}).get("usage"), "timeout": self.timeout}
            model = (out or {}).get("model") or (body.get("model") if body.get("model") != "default" else "")
            self.last_log_id = self.log("llm", self.purpose or "Запрос к модели", "error" if error else "ok",
                                        " ".join(str(self.title or last_user).split())[:200], data,
                                        int((time.time() - started) * 1000), model or "")
        except Exception:  # noqa: BLE001
            pass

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

    def check(self, reload: bool = False) -> dict:
        """Готов ли вход, без запроса к модели: токен и каталог моделей (reload — перечитать каталог)."""
        started = time.time()
        error = None
        try:
            self.gigacode.token()
            self.gigacode.config(force=reload)
        except GigaCodeError as e:
            error = str(e)
        st = self.gigacode.status()
        return {"state": st["state"], "ready": st["state"] == "ready" and not error,
                "reachable": st["state"] in ("ready", "needs_login"), "base": st["base"], "login": st["login"],
                "model": self.model or None, "models": st["models"], "model_list": st["model_list"], "login_url": st["login_url"],
                "seconds_left": st["seconds_left"], "error": error,
                "latency_ms": int((time.time() - started) * 1000)}


def _cut(value) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return text if len(text) <= MAX_LOG_TEXT else text[:MAX_LOG_TEXT] + "\n… (обрезано, всего {} символов)".format(len(text))


def _with_login(e: GigaCodeError, gc: GigaCode) -> str:
    url = gc.login_url() if e.needs_login else None
    return "{}. Войдите: {}".format(e, url) if url else str(e)


def transcript(history: List[dict]) -> str:
    """Реплики одним текстом: «Пользователь: …» / «Ассистент: …»."""
    who = {"user": "Пользователь", "assistant": "Ассистент"}
    return "\n".join("{}: {}".format(who.get(m.get("role"), m.get("role")), m.get("content") or "") for m in history)
