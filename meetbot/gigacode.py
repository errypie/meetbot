"""GigaCode прямо в meetbot: вход, свежий токен и запросы к модели в формате OpenAI.

Отдельный giga-proxy и gigacode-serve не нужны, CLI ``gigacode`` тоже. Поток входа тот же, что у
официальных клиентов:

1. Создаём ``device_code`` (64 hex) и даём ссылку ``{base}/connect?code=<device_code>&ide=cli/<os>``.
   Пользователь входит в браузере доменной учёткой — один раз.
2. ``POST {base}/api/v2/auth/plugin`` с этим ``device_code`` отдаёт JWT примерно на 10 минут.
   Тот же ``device_code`` даёт следующий токен уже без браузера; фоновый поток обновляет его заранее.
3. ``GET {base}/api/v2/config`` с токеном отдаёт адрес чата и каталог моделей.
4. Запрос к модели — OpenAI ``chat/completions`` как есть: ``chat({"messages": [...]})``.

``device_code`` хранит вызывающий (meetbot — в своей базе); токен живёт только в памяти. Ни токен,
ни ``device_code`` не попадают в логи, статус и ответы API.
"""
from __future__ import annotations

import base64
import getpass
import json
import os
import platform
import re
import secrets
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import asdict, dataclass, field, fields, replace
from typing import Callable, Dict, List, Optional

PUBLIC_HOST = "gigacode.ru"
PUBLIC_LOGIN_PAGE = "https://gitverse.ru/services/gigacode/add-account"
DEFAULT_PLUGIN_NAME = "cli"            # как в ссылке входа ide=cli/<os>
DEFAULT_PLUGIN_VERSION = "26.11.141"
DEFAULT_ENV_VERSION = "1.0"            # config требует непустой claim env_version
REFRESH_BUFFER = 120                   # обновлять токен за столько секунд до истечения
FALLBACK_TTL = 600                     # сервер не сказал срок — считаем 10 минут
LOGIN_POLL = 5                         # как часто проверять подтверждение входа, с
LOGIN_FAST_WINDOW = 15 * 60            # первые 15 минут после ссылки проверяем часто
MAX_RESPONSE = 10 * 1024 * 1024
USER_AGENT = "meetbot"
LOOPBACK = ("127.0.0.1", "localhost", "::1")
# Имена модели «по умолчанию»: заменяем на модель из каталога
MODEL_ALIASES = ("", "default", "gigacode", "auto")
# Вход, уже выполненный другими клиентами на этой машине: подхватываем, чтобы не входить заново
PROXY_STATE_FILE = "~/.gigacode-proxy/state.json"
CLI_DEVICE_FILE = "~/.gigacode/device_id"


class GigaCodeError(Exception):
    """Модель недоступна. Текст можно показывать пользователю."""

    def __init__(self, message: str, *, needs_login: bool = False, status: int = 502):
        super().__init__(message)
        self.needs_login = needs_login
        self.status = status


def default_env_name() -> str:
    return {"Darwin": "mac", "Windows": "win"}.get(platform.system(), "linux")


def normalize_base(value: str) -> str:
    """``gigacode.sberbank.ru`` или любой URL контура → ``https://gigacode.sberbank.ru``.

    Обычный http разрешён только для loopback: так проверяется имитация бэкенда в тестах.
    """
    raw = (value or "").strip()
    if not raw:
        raise ValueError("Укажите адрес контура GigaCode, например gigacode.sberbank.ru")
    if "://" not in raw:
        raw = "https://" + raw
    try:
        parts = urllib.parse.urlsplit(raw)
        host = parts.hostname
    except ValueError:
        raise ValueError("Некорректный адрес контура: {}".format(value))
    if parts.scheme not in ("https", "http") or not host or parts.username or parts.password \
            or parts.query or parts.fragment:
        raise ValueError("Контур GigaCode — адрес вида gigacode.sberbank.ru или https://gigacode.sberbank.ru")
    if parts.scheme == "http" and host not in LOOPBACK:
        raise ValueError("Без HTTPS можно только к localhost")
    path = parts.path.rstrip("/")
    for suffix in ("/api/v2/config", "/api/v2/auth/plugin", "/api/v2/chat/completions", "/connect"):
        if path.endswith(suffix):
            path = path[: -len(suffix)]
    return "{}://{}{}".format(parts.scheme, parts.netloc, path).rstrip("/")


def decode_jwt_payload(token: str) -> dict:
    """Claims JWT без проверки подписи: нужны только exp, iss, login."""
    parts = token.split(".")
    if len(parts) < 2:
        return {}
    try:
        data = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
    except (ValueError, TypeError):
        return {}
    return data if isinstance(data, dict) else {}


def _unix_seconds(value) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        return None
    return value / 1000.0 if value > 1e11 else float(value)


@dataclass(frozen=True)
class Profile:
    """Всё для входа. Пользователь задаёт только ``base`` и ``login``."""
    base: str = ""
    login: str = ""
    device_code: str = field(default="", repr=False)
    plugin_name: str = DEFAULT_PLUGIN_NAME
    plugin_version: str = DEFAULT_PLUGIN_VERSION
    env_name: str = field(default_factory=default_env_name)
    env_version: str = DEFAULT_ENV_VERSION
    locale: str = "ru"
    ca_file: str = ""
    insecure: bool = False

    @property
    def configured(self) -> bool:
        return bool(self.base and self.login)

    @classmethod
    def from_dict(cls, data: dict) -> "Profile":
        known = {f.name for f in fields(cls)}
        return cls(**{k: v for k, v in (data or {}).items() if k in known and v is not None})

    def to_dict(self) -> dict:
        return asdict(self)


def import_existing_login(proxy_state: str = PROXY_STATE_FILE, cli_device: str = CLI_DEVICE_FILE) -> dict:
    """Вход другого клиента на этой машине: {base?, login?, device_code} или {}.

    Сначала файл состояния giga-proxy (там есть и контур, и логин), потом ``device_id`` CLI gigacode.
    """
    try:
        with open(os.path.expanduser(proxy_state), encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get("device_code"), str) and data["device_code"].strip():
            return {k: data[k] for k in ("base", "login", "device_code", "plugin_version", "env_name", "env_version")
                    if isinstance(data.get(k), str) and data[k].strip()}
    except (OSError, ValueError):
        pass
    try:
        with open(os.path.expanduser(cli_device), encoding="utf-8") as f:
            code = f.read().strip()
        if code and len(code) <= 200 and code.isprintable():
            return {"device_code": code}
    except (OSError, UnicodeDecodeError):
        pass
    return {}


def _as_login(value: str) -> Optional[str]:
    """«12345678@sigma.example.ru» или «sigma.example.ru@12345678» → «12345678@sigma.example.ru»; иначе None."""
    m = re.fullmatch(r"([A-Za-z0-9._-]+)@([A-Za-z0-9._-]+)", (value or "").strip())
    if not m:
        return None
    user, domain = m.groups()
    if "." not in domain and "." in user:
        user, domain = domain, user
    if "." not in domain or not re.search(r"[A-Za-z]{2,}$", domain):
        return None
    return "{}@{}".format(user, domain).lower()


def guess_login(work_dir: str = "/home/work") -> Optional[str]:
    """Доменная учётка этой машины: имя пользователя, домашняя папка или папка в /home/work.

    На АРМ доменный пользователь называется «12345678@sigma.example.ru», а его рабочая папка —
    ``/home/work/12345678@sigma.example.ru``. Без «@домен» (обычная локальная учётка) — None.
    """
    candidates = []
    try:
        candidates.append(getpass.getuser())
    except Exception:  # noqa: BLE001
        pass
    candidates.append(os.path.basename(os.path.expanduser("~").rstrip("/")))
    try:
        uid = os.getuid()
        for name in sorted(os.listdir(work_dir)):
            try:
                if os.stat(os.path.join(work_dir, name)).st_uid == uid:
                    candidates.append(name)
            except OSError:
                continue
    except (OSError, AttributeError):
        pass
    for c in candidates:
        login = _as_login(c)
        if login:
            return login
    return None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Токен не должен уйти на другой хост по редиректу."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _error_detail(e: urllib.error.HTTPError) -> str:
    """Короткое описание ошибки из тела ответа (OAuth-поле ``error``, OpenAI ``error.message``)."""
    try:
        raw = e.read(4096).decode("utf-8", "replace")
    except Exception:  # noqa: BLE001
        return ""
    try:
        data = json.loads(raw or "{}")
    except ValueError:
        return " ".join(raw.split())[:160]
    if not isinstance(data, dict):
        return ""
    if isinstance(data.get("error"), dict):
        data = data["error"]
    parts: List[str] = []
    for key in ("error", "code", "error_description", "message", "detail"):
        value = data.get(key)
        if isinstance(value, (str, int)) and str(value) not in parts:
            parts.append(str(value)[:120])
    return "; ".join(parts)[:200]


def _reason(e: Exception) -> str:
    return str(getattr(e, "reason", None) or e)[:200]


class GigaCode:
    """Вход, свежий токен, каталог моделей и чат GigaCode. Потокобезопасен.

    ``on_profile_change`` получает профиль при каждой смене (там ``device_code`` — его нужно хранить)::

        gc = GigaCode(Profile(base="gigacode.sberbank.ru", login="user@sigma.sbrf.ru"))
        url = gc.start_login()          # открыть в браузере один раз
        gc.chat({"messages": [{"role": "user", "content": "Привет"}]})["choices"][0]["message"]["content"]
    """

    def __init__(self, profile: Optional[Profile] = None, *,
                 on_profile_change: Optional[Callable[[Profile], None]] = None,
                 log: Optional[Callable[[str], None]] = None,
                 refresh_buffer: float = REFRESH_BUFFER, timeout: float = 30):
        self._profile = profile or Profile()
        self._on_profile_change = on_profile_change
        self._log = log or (lambda _text: None)
        self.refresh_buffer = refresh_buffer
        self.timeout = timeout
        self._lock = threading.RLock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._watcher: Optional[threading.Thread] = None
        self._reset_runtime()

    def _reset_runtime(self):
        self._token: Optional[str] = None
        self._claims: dict = {}
        self._expires_at = 0.0
        self._config: Optional[dict] = None
        self._last_error: Optional[str] = None
        self._needs_login = False
        self._login_started_at: Optional[float] = None
        self._refreshed_at: Optional[float] = None
        self._opener = None

    # --- профиль и вход -----------------------------------------------------------
    @property
    def profile(self) -> Profile:
        return self._profile

    def configure(self, base: str, login: str, **extra) -> Profile:
        """Задать контур, логин и TLS. Смена учётки — нужен новый вход; пустые значения — «не настроено»."""
        base = normalize_base(base) if (base or "").strip() else ""
        login = (login or "").strip()
        with self._lock:
            old = self._profile
            # первый раз (было пусто) — device_code сохраняем: он мог прийти из импорта
            same_account = (not old.base or old.base == base) and (not old.login or old.login.lower() == login.lower())
            updates = {k: v for k, v in extra.items() if v is not None}
            profile = replace(old, base=base, login=login, device_code=old.device_code if same_account else "",
                              **updates)
            if profile != old:
                self._set_profile(profile, reset=not same_account or any(getattr(old, k) != v for k, v in updates.items()))
            return profile

    def start_login(self) -> str:
        """Создаёт device_code, если его ещё нет, и возвращает ссылку для входа в браузере."""
        with self._lock:
            if not self._profile.configured:
                raise GigaCodeError("Укажите контур и логин GigaCode", status=400)
            if not self._profile.device_code:
                self._set_profile(replace(self._profile, device_code=secrets.token_hex(32)), reset=True)
            self._needs_login = True
            self._login_started_at = time.time()
            self._wake.set()
            return self.login_url() or ""

    def use_device_code(self, device_code: str, **extra) -> None:
        """Взять device_code уже выполненного входа (giga-proxy, CLI gigacode) — без новой ссылки."""
        code = (device_code or "").strip()
        if not code:
            raise ValueError("Пустой device_code")
        with self._lock:
            updates = {k: v for k, v in extra.items() if v is not None}
            self._set_profile(replace(self._profile, device_code=code, **updates), reset=True)

    def logout(self) -> None:
        """Забыть device_code и токен. Дальше нужен новый вход."""
        with self._lock:
            self._set_profile(replace(self._profile, device_code=""), reset=True)

    def login_url(self) -> Optional[str]:
        p = self._profile
        if not (p.base and p.device_code):
            return None
        query = urllib.parse.urlencode({"code": p.device_code, "ide": "{}/{}".format(p.plugin_name, p.env_name)})
        if urllib.parse.urlsplit(p.base).hostname == PUBLIC_HOST:
            return "{}?{}".format(PUBLIC_LOGIN_PAGE, query)
        return "{}/connect?{}".format(p.base, query)

    def _set_profile(self, profile: Profile, reset: bool):
        self._profile = profile
        if reset:
            self._reset_runtime()
        if self._on_profile_change:
            self._on_profile_change(profile)
        self._wake.set()

    # --- токен ------------------------------------------------------------------
    def token(self, force: bool = False) -> str:
        """Действующий токен. GigaCodeError с needs_login=True — ждём входа в браузере."""
        with self._lock:
            if not force and self._token and time.time() < self._expires_at - self.refresh_buffer:
                return self._token
            try:
                self._refresh()
            except GigaCodeError as e:
                self._last_error = str(e)
                # не истёкший токен лучше ошибки: бэкенд его ещё примет
                if not force and self._token and time.time() < self._expires_at and not e.needs_login:
                    self._log("обновить токен не удалось, отдаю текущий: {}".format(e))
                    return self._token
                raise
            return self._token  # type: ignore[return-value]

    def _refresh(self):
        p = self._profile
        if not p.configured:
            raise GigaCodeError("GigaCode не настроен: укажите контур и логин в настройках", status=503)
        if not p.device_code:
            self._needs_login = True
            raise GigaCodeError("Вход в GigaCode не выполнен: нажмите «Войти» в настройках",
                                needs_login=True, status=401)
        body = {
            "device_code": p.device_code,
            "login": self._claims.get("login") or p.login,
            "plugin_name": p.plugin_name,
            "plugin_version": p.plugin_version,
            "env_name": p.env_name,
            "env_version": p.env_version or DEFAULT_ENV_VERSION,
            "locale": p.locale,
        }
        url = p.base + "/api/v2/auth/plugin"
        try:
            data = self._request_json(url, body=body)
        except urllib.error.HTTPError as e:
            detail = _error_detail(e)
            low = detail.lower()
            pending = ("authorization_pending" in low or "slow_down" in low or e.code in (401, 403)
                       or (e.code == 400 and (not low or "invalid_grant" in low or "access_denied" in low)))
            self._needs_login = pending
            raise GigaCodeError("Выдача токена: HTTP {}{}{}".format(
                e.code, " ({})".format(detail) if detail else "",
                ". Подтвердите вход по ссылке" if pending else ""), needs_login=pending,
                status=401 if pending else 502)
        except (urllib.error.URLError, OSError, ValueError) as e:
            raise GigaCodeError("Выдача токена: {} недоступен ({})".format(url, _reason(e)))
        token = data.get("access_token")
        if not isinstance(token, str) or not token.strip():
            err = data.get("error")
            pending = err in ("authorization_pending", "slow_down")
            self._needs_login = pending
            raise GigaCodeError("Выдача токена: в ответе нет access_token{}".format(
                " ({})".format(err) if err else ""), needs_login=pending, status=401 if pending else 502)
        self._token = token.strip()
        self._claims = decode_jwt_payload(self._token)
        now = time.time()
        expires_in = data.get("expires_in")
        if isinstance(expires_in, (int, float)) and not isinstance(expires_in, bool) and expires_in > 0:
            self._expires_at = now + float(expires_in)
        else:
            self._expires_at = _unix_seconds(self._claims.get("exp")) or now + FALLBACK_TTL
        self._config = None
        self._needs_login = False
        self._login_started_at = None
        self._last_error = None
        self._refreshed_at = now
        self._log("получен токен GigaCode, живёт {} с".format(int(self._expires_at - now)))

    # --- конфигурация бэкенда -------------------------------------------------------
    def config(self, force: bool = False) -> dict:
        """Конфигурация бэкенда под текущий токен: chat.url, chat.models и прочее."""
        with self._lock:
            token = self.token()
            if self._config is not None and not force:
                return self._config
            url = self._profile.base + "/api/v2/config"
            for attempt in (1, 2):
                try:
                    data = self._request_json(url, token=token)
                    break
                except urllib.error.HTTPError as e:
                    if e.code == 401 and attempt == 1:
                        token = self.token(force=True)
                        continue
                    detail = _error_detail(e)
                    raise GigaCodeError("Конфигурация GigaCode: HTTP {}{}".format(
                        e.code, " ({})".format(detail) if detail else ""))
                except (urllib.error.URLError, OSError, ValueError) as e:
                    raise GigaCodeError("Конфигурация GigaCode: {} недоступен ({})".format(url, _reason(e)))
            config = _unwrap_config(data)
            if config is None:
                raise GigaCodeError("Конфигурация GigaCode: в ответе нет раздела chat")
            self._config = config
            return config

    def chat_url(self) -> str:
        chat = self.config().get("chat") or {}
        url = chat.get("url") if isinstance(chat, dict) else None
        if isinstance(url, str) and _chat_url_ok(url, self._profile.base):
            return url
        return self._profile.base + "/api/v2/chat/completions"

    def models(self) -> List[str]:
        return [m["id"] for m in _catalog(self.config())]

    # --- модель -----------------------------------------------------------------------
    def chat(self, body: dict, *, timeout: Optional[float] = None) -> dict:
        """OpenAI ``chat/completions``: тело запроса как есть → ответ как есть (``choices[0].message``).

        Модель не указана или «default» — первая из каталога. Поток (``stream``) не поддерживается.
        Токен отозван раньше срока (401) — обновляем один раз и повторяем.
        """
        data = dict(body)
        data["stream"] = False
        model = data.get("model")
        if not isinstance(model, str) or model.strip().lower() in MODEL_ALIASES:
            models = self.models()
            if not models:
                raise GigaCodeError("В каталоге GigaCode нет моделей")
            data["model"] = models[0]
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        url = self.chat_url()
        for attempt in (1, 2):
            token = self.token(force=attempt == 2)
            try:
                with self.open(url, token=token, data=raw, timeout=timeout) as r:
                    payload = r.read(MAX_RESPONSE + 1)
                break
            except urllib.error.HTTPError as e:
                if e.code == 401 and attempt == 1:
                    e.close()
                    continue
                detail = _error_detail(e)
                raise GigaCodeError("GigaCode: HTTP {}{}".format(e.code, ": " + detail if detail else ""),
                                    status=e.code)
            except (urllib.error.URLError, OSError) as e:
                raise GigaCodeError("GigaCode недоступен: {}".format(_reason(e)))
        if len(payload) > MAX_RESPONSE:
            raise GigaCodeError("Ответ GigaCode слишком большой")
        try:
            out = json.loads(payload.decode("utf-8", "replace") or "{}")
        except ValueError:
            raise GigaCodeError("Ответ GigaCode не JSON: {}".format(payload[:200].decode("utf-8", "replace")))
        if not isinstance(out, dict):
            raise GigaCodeError("Ответ GigaCode не JSON-объект")
        return out

    # --- статус и фон -------------------------------------------------------------------
    def status(self) -> Dict[str, object]:
        """Сводка без секретов: можно показывать в интерфейсе и логах."""
        with self._lock:
            p = self._profile
            now = time.time()
            if not p.configured:
                state = "not_configured"
            elif self._token and now < self._expires_at:
                state = "ready"
            elif self._needs_login or not p.device_code:
                state = "needs_login"
            else:
                state = "error" if self._last_error else "idle"
            catalog = _catalog(self._config) if self._config is not None else None
            models = [m["id"] for m in catalog] if catalog is not None else None
            return {
                "state": state,
                "base": p.base or None,
                "login": self._claims.get("login") or p.login or None,
                "device_code_present": bool(p.device_code),
                "seconds_left": int(self._expires_at - now) if self._token else None,
                "refreshed_at": int(self._refreshed_at) if self._refreshed_at else None,
                "models": models,
                "model_list": catalog,
                "login_url": self.login_url() if state == "needs_login" else None,
                "last_error": self._last_error,
            }

    def start_background(self) -> None:
        """Фоновое обновление: ловит подтверждение входа и обновляет токен заранее."""
        if self._watcher is None:
            self._watcher = threading.Thread(target=self._watch, name="gigacode-token", daemon=True)
            self._watcher.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def _next_wait(self) -> float:
        with self._lock:
            p = self._profile
            if not (p.configured and p.device_code):
                return 3600
            if self._needs_login or not self._token:
                started = self._login_started_at
                fast = started is not None and time.time() - started < LOGIN_FAST_WINDOW
                return LOGIN_POLL if fast else 60
            return max(1.0, min(self._expires_at - self.refresh_buffer - time.time(), 60.0))

    def _watch(self):
        while not self._stop.is_set():
            self._wake.wait(self._next_wait())
            self._wake.clear()
            if self._stop.is_set():
                return
            p = self._profile
            if not (p.configured and p.device_code):
                continue
            try:
                self.token()
                self.config()
            except GigaCodeError as e:
                if not e.needs_login:
                    self._log("фоновое обновление GigaCode: {}".format(e))
            except Exception as e:  # noqa: BLE001
                self._log("фоновое обновление GigaCode упало: {!r}".format(e))

    # --- HTTP -------------------------------------------------------------------------
    def open(self, url: str, *, token: Optional[str] = None, data: Optional[bytes] = None,
             timeout: Optional[float] = None):
        """Запрос к бэкенду без редиректов. Прокси из окружения (HTTPS_PROXY) учитывается."""
        with self._lock:
            if self._opener is None:
                ctx = self._ssl_context()
                self._opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx), _NoRedirect())
            opener = self._opener
        headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
        if data is not None:
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = "Bearer " + token
        req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
        return opener.open(req, timeout=timeout or self.timeout)

    def _ssl_context(self) -> ssl.SSLContext:
        """Системные корневые сертификаты плюс сертификат компании (файл .crt/.pem или папка с ними)."""
        p = self._profile
        ctx = ssl.create_default_context()
        if p.ca_file:
            path = os.path.expanduser(p.ca_file)
            try:
                if os.path.isdir(path):
                    ctx.load_verify_locations(capath=path)
                else:
                    ctx.load_verify_locations(cafile=path)
            except (OSError, ssl.SSLError) as e:
                raise GigaCodeError("Не прочитать сертификат {}: {}".format(p.ca_file, _reason(e)), status=500)
        if p.insecure:
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        return ctx

    def _request_json(self, url: str, *, body: Optional[dict] = None, token: Optional[str] = None) -> dict:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        with self.open(url, token=token, data=data) as r:
            raw = r.read(MAX_RESPONSE + 1)
        if len(raw) > MAX_RESPONSE:
            raise ValueError("ответ слишком большой")
        parsed = json.loads(raw.decode("utf-8", "replace") or "{}")
        if not isinstance(parsed, dict):
            raise ValueError("ответ не JSON-объект")
        return parsed


def _catalog(config: dict) -> List[dict]:
    """Каталог моделей из ``/api/v2/config``: [{id, label}]. label — понятное имя, если контур его прислал."""
    chat = config.get("chat") if isinstance(config, dict) else None
    rows = chat.get("models") if isinstance(chat, dict) else None
    out, seen = [], set()
    for r in rows or []:
        if not isinstance(r, dict) or not isinstance(r.get("model"), str) or not r["model"].strip() or r["model"] in seen:
            continue
        seen.add(r["model"])
        label = next((r[k] for k in ("name", "title", "displayName", "display_name", "label")
                      if isinstance(r.get(k), str) and r[k].strip() and r[k].strip() != r["model"]), "")
        out.append({"id": r["model"], "label": label.strip()})
    return out


def _unwrap_config(data: dict) -> Optional[dict]:
    if isinstance(data.get("chat"), dict):
        return data
    for key in ("config", "data", "result"):
        inner = data.get(key)
        if isinstance(inner, dict) and isinstance(inner.get("chat"), dict):
            return inner
    return None


def _chat_url_ok(url: str, base: str) -> bool:
    """Адрес чата из конфигурации: только https (или http к loopback, если и сам контур такой)."""
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    if parts.scheme == "https" and parts.hostname:
        return True
    return parts.scheme == "http" and parts.hostname in LOOPBACK and base.startswith("http://")
