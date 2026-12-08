"""Клиент модели: giga-proxy (по умолчанию) или gigacode-serve.

- proxy: OpenAI-совместимый ``POST {llm_proxy_url}/chat/completions`` — прямо в модель, быстро.
- serve: ``POST {llm_serve_url}/api/chat`` — через агента gigacode, если понадобятся инструменты.

Логика ассистента вызывает только ``complete(prompt)`` и не знает, какой бэкенд выбран.
"""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from typing import Optional

BACKENDS = ("proxy", "serve")


class LLMError(RuntimeError):
    pass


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

    def complete(self, prompt: str, system: str = "", *, timeout: Optional[float] = None) -> str:
        """Текст ответа модели на один запрос."""
        if self.backend == "proxy":
            messages = ([{"role": "system", "content": system}] if system else []) + \
                       [{"role": "user", "content": prompt}]
            body = {"model": self.model or "default", "messages": messages, "stream": False}
            data = self._call("POST", self.proxy_url + "/chat/completions", body, timeout=timeout)
            try:
                return data["choices"][0]["message"]["content"] or ""
            except (KeyError, IndexError, TypeError):
                raise LLMError("В ответе модели нет choices[0].message.content")
        text = "{}\n\n{}".format(system, prompt) if system else prompt
        data = self._call("POST", self.serve_url + "/api/chat", {"prompt": text}, timeout=timeout)
        return data.get("response") or ""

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
