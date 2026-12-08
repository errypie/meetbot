"""Клиент модели: giga-proxy (по умолчанию) или gigacode-serve.

- proxy: OpenAI-совместимый ``POST {llm_proxy_url}/chat/completions`` — прямо в модель, быстро.
- serve: ``POST {llm_serve_url}/api/chat`` — через агента gigacode, если понадобятся инструменты.

Логика ассистента вызывает только ``complete(prompt)`` и не знает, какой бэкенд выбран.
Для беседы с памятью: ``complete(..., history=[...])`` (прокси получает прошлые реплики) или живая сессия
gigacode-serve — ``session_open`` / ``session_say`` / ``session_close``: агент сам помнит весь разговор.
"""
from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.request
from typing import Iterator, List, Optional
from urllib.parse import quote

BACKENDS = ("proxy", "serve")


class LLMError(RuntimeError):
    pass


class SessionGone(LLMError):
    """Живой сессии gigacode-serve больше нет (перезапуск сервера, закрыта по таймауту) — нужна новая."""


class LLMClient:
    def __init__(self, backend: str = "proxy", proxy_url: str = "http://127.0.0.1:8766/v1",
                 serve_url: str = "http://127.0.0.1:8765", model: str = "", api_key: str = "", timeout: float = 120):
        if backend not in BACKENDS:
            raise LLMError("Бэкенд модели: proxy или serve")
        self.backend = backend
        self.proxy_url = proxy_url.rstrip("/")
        self.serve_url = serve_url.rstrip("/")
        self.model = model
        self.api_key = api_key
        self.timeout = timeout

    @classmethod
    def from_settings(cls, s: dict, timeout: Optional[float] = None) -> "LLMClient":
        return cls(s["llm_backend"], s["llm_proxy_url"], s["llm_serve_url"], s["llm_model"], s["llm_api_key"],
                   timeout if timeout is not None else float(s["llm_timeout"]))

    @property
    def url(self) -> str:
        return self.proxy_url if self.backend == "proxy" else self.serve_url

    def _call(self, method: str, url: str, body=None, timeout: Optional[float] = None):
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.api_key:
            headers["Authorization"] = "Bearer " + self.api_key
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as r:
                raw = r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            raise LLMError(_http_error(e)) from None
        except (urllib.error.URLError, OSError) as e:
            raise LLMError("{} недоступен: {}".format(url, getattr(e, "reason", e))) from None
        try:
            return json.loads(raw) if raw else {}
        except ValueError:
            raise LLMError("Ответ не JSON: {}".format(raw[:200])) from None

    def complete(self, prompt: str, system: str = "", *, timeout: Optional[float] = None,
                 history: Optional[List[dict]] = None) -> str:
        """Текст ответа модели на один запрос. history — прошлые реплики [{role: user|assistant, content}]."""
        history = [m for m in history or [] if m.get("role") in ("user", "assistant") and m.get("content")]
        if self.backend == "proxy":
            messages = ([{"role": "system", "content": system}] if system else []) + history + \
                       [{"role": "user", "content": prompt}]
            body = {"model": self.model or "default", "messages": messages, "stream": False}
            data = self._call("POST", self.proxy_url + "/chat/completions", body, timeout=timeout)
            try:
                return data["choices"][0]["message"]["content"] or ""
            except (KeyError, IndexError, TypeError):
                raise LLMError("В ответе модели нет choices[0].message.content")
        if history:
            prompt = "Разговор до этого:\n{}\n\n{}".format(transcript(history), prompt)
        text = "{}\n\n{}".format(system, prompt) if system else prompt
        data = self._call("POST", self.serve_url + "/api/chat", {"prompt": text}, timeout=timeout)
        return data.get("response") or ""

    # --- живая сессия gigacode-serve: один разговор на весь день ------------------------
    def session_open(self, title: str) -> str:
        """Новая сессия агента (без доступа к инструментам: permissionPolicy=reject). Возвращает её id."""
        data = self._call("POST", self.serve_url + "/session",
                          {"sessionScope": "thread", "permissionPolicy": "reject", "displayName": title}, timeout=30)
        sid = data.get("sessionId")
        if not sid:
            raise LLMError("gigacode-serve не вернул sessionId")
        return sid

    def session_close(self, sid: str) -> None:
        try:
            self._call("DELETE", "{}/session/{}".format(self.serve_url, quote(sid)), timeout=5)
        except LLMError:
            pass

    def session_say(self, sid: str, text: str, *, timeout: Optional[float] = None) -> str:
        """Реплика в живую сессию и ответ агента целиком (ждём turn_complete в потоке событий)."""
        base = "{}/session/{}".format(self.serve_url, quote(sid))
        try:
            sent = self._call("POST", base + "/prompt",
                              {"prompt": [{"type": "text", "text": text}], "source": "meetbot"}, timeout=15)
        except LLMError as e:
            if re.match(r"HTTP (404|409)\b", str(e)):
                raise SessionGone(str(e)) from None
            raise
        pid, after = sent.get("promptId"), sent.get("lastEventId")
        if not pid:
            raise LLMError("gigacode-serve не принял сообщение")
        headers = {"Accept": "text/event-stream"}
        if after is not None:
            headers["Last-Event-ID"] = str(after)
        if self.api_key:
            headers["Authorization"] = "Bearer " + self.api_key
        deadline = time.time() + (timeout or self.timeout)
        parts: List[str] = []
        req = urllib.request.Request(base + "/events", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=max(1.0, deadline - time.time())) as r:
                for ev in _sse_events(r):
                    if time.time() > deadline:
                        raise LLMError("gigacode-serve не ответил вовремя")
                    d = ev.get("data") or {}
                    kind = ev.get("type")
                    if kind == "session_update" and d.get("promptId") == pid:
                        u = d.get("update") or {}
                        if u.get("sessionUpdate") == "agent_message_chunk":
                            parts.append((u.get("content") or {}).get("text") or "")
                    elif kind == "turn_complete" and d.get("promptId") == pid:
                        return "".join(parts).strip()
                    elif kind == "turn_error" and d.get("promptId") == pid:
                        raise LLMError(d.get("message") or "Ошибка агента")
                    elif kind in ("session_died", "session_closed"):
                        raise SessionGone(d.get("error") or kind)
        except urllib.error.HTTPError as e:
            if e.code in (404, 409):
                raise SessionGone(_http_error(e)) from None
            raise LLMError(_http_error(e)) from None
        except (urllib.error.URLError, OSError) as e:
            raise LLMError("{} недоступен: {}".format(self.serve_url, getattr(e, "reason", e))) from None
        raise SessionGone("поток событий сессии закрылся без ответа")

    def check(self) -> dict:
        """Быстрая проверка без запроса к модели: жив ли бэкенд и что он знает."""
        started = time.time()
        out = {"backend": self.backend, "url": self.url, "reachable": False, "ready": False,
               "error": None, "latency_ms": None, "models": None, "login_url": None}
        try:
            if self.backend == "proxy":
                root = self.proxy_url[:-3] if self.proxy_url.endswith("/v1") else self.proxy_url
                health = self._call("GET", root + "/health", timeout=3)
                out.update(reachable=True, ready=health.get("state") == "ready")
                if out["ready"]:
                    models = self._call("GET", self.proxy_url + "/models", timeout=10)
                    out["models"] = [m.get("id") for m in models.get("data") or []]
                else:
                    out["error"] = "Прокси не вошёл в GigaCode (состояние {})".format(health.get("state"))
            else:
                health = self._call("GET", self.serve_url + "/health", timeout=3)
                out.update(reachable=True, ready=bool(health.get("ok", True)))
        except LLMError as e:
            out["error"] = str(e)
        out["latency_ms"] = int((time.time() - started) * 1000)
        return out


def _http_error(e: urllib.error.HTTPError) -> str:
    try:
        data = json.loads(e.read().decode("utf-8", "replace") or "{}")
    except ValueError:
        return "HTTP {}".format(e.code)
    err = data.get("error") if isinstance(data, dict) else None
    if isinstance(err, dict):
        msg = err.get("message") or str(err)
        if err.get("loginUrl"):
            msg += ". Войдите: " + err["loginUrl"]
        return "HTTP {}: {}".format(e.code, msg)
    return "HTTP {}: {}".format(e.code, err or data)


def transcript(history: List[dict]) -> str:
    """Реплики одним текстом: «Пользователь: …» / «Ассистент: …»."""
    who = {"user": "Пользователь", "assistant": "Ассистент"}
    return "\n".join("{}: {}".format(who.get(m.get("role"), m.get("role")), m.get("content") or "") for m in history)


def _sse_events(stream) -> Iterator[dict]:
    """События text/event-stream: {"id", "type", "data"} из строк id:/event:/data:."""
    data: List[str] = []
    event = None
    for raw in stream:
        line = raw.decode("utf-8", "replace").rstrip("\r\n")
        if not line:
            if data:
                try:
                    payload = json.loads("\n".join(data))
                except ValueError:
                    payload = {}
                if isinstance(payload, dict):
                    payload.setdefault("type", event)
                    yield payload
            data, event = [], None
        elif line.startswith("data:"):
            data.append(line[5:].lstrip())
        elif line.startswith("event:"):
            event = line[6:].strip()
