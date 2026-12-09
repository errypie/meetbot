"""SQLite: настройки, состояние опроса, приглашения и ошибки сервисов."""
from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

DEFAULT_SETTINGS: Dict[str, Any] = {
    # Exchange
    "ews_server": "",
    "ews_email": "",
    "ca_bundle": "",
    "polling_enabled": True,
    "poll_seconds": 30,
    "initial_days": 3,
    # рабочее время для поиска окон (пока своё; потом — из системы Х)
    "work_start": "09:00",
    "work_end": "18:00",
    "work_days": [0, 1, 2, 3, 4],
    "work_hours_source": "outlook",
    "auto_reply": True,
    "jazz_link": "",  # моя постоянная конференция SberJazz: подставляется в новые встречи с видеосвязью  # общий выключатель авто-ответов категорий  # outlook — рабочее время из Outlook людей; settings — часы выше
    "free_slots_count": 5,
    "slot_search_days": 14,
    # модель: GigaCode встроен в meetbot — нужны только контур и логин, вход один раз в браузере
    "llm_base": "gigacode.sberbank.ru",
    "llm_login": "",
    "llm_ca_file": "",  # корневой сертификат компании для GigaCode; пусто — тот же, что для Exchange
    "llm_model": "",
    "llm_timeout": 120,
    "debug_log": True,  # журнал отладки: запросы к модели, её ответы и выбор категорий (страница «Отладка»)
}
SECRET_SETTINGS: tuple = ()

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id TEXT NOT NULL UNIQUE,
    item_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    organizer TEXT NOT NULL DEFAULT '',
    start TEXT,
    "end" TEXT,
    received_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new',
    data TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS invites_received ON invites(received_at);
CREATE TABLE IF NOT EXISTS service_errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    at TEXT NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cache (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS cache_updated ON cache(updated_at);
CREATE TABLE IF NOT EXISTS photos (
    email TEXT PRIMARY KEY,
    data BLOB,
    content_type TEXT NOT NULL DEFAULT '',
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
    email TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    department TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'outlook',
    uses INTEGER NOT NULL DEFAULT 0,
    last_used REAL NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ok',
    ms INTEGER,
    model TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS ai_log_at ON ai_log(at);
CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    role TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'text',
    text TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);
"""
INVITE_STATUSES = ("new", "seen", "done")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Database:
    def __init__(self, path: str):
        self.path = path
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.executescript(SCHEMA)
            self._conn.commit()

    def _q(self, sql: str, args=()) -> List[sqlite3.Row]:
        with self._lock:
            cur = self._conn.execute(sql, args)
            rows = cur.fetchall()
            self._conn.commit()
            return rows

    # --- настройки и состояние ----------------------------------------------
    def settings(self) -> Dict[str, Any]:
        out = dict(DEFAULT_SETTINGS)
        for row in self._q("SELECT key, value FROM settings"):
            if row["key"] in out:
                out[row["key"]] = json.loads(row["value"])
        return out

    def save_settings(self, values: Dict[str, Any]) -> None:
        with self._lock:
            for key, value in values.items():
                if key in DEFAULT_SETTINGS:
                    self._conn.execute("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)",
                                       (key, json.dumps(value, ensure_ascii=False)))
            self._conn.commit()

    def get_state(self, key: str, default=None):
        rows = self._q("SELECT value FROM state WHERE key = ?", (key,))
        return json.loads(rows[0]["value"]) if rows else default

    def set_state(self, key: str, value) -> None:
        self._q("INSERT OR REPLACE INTO state(key, value) VALUES (?, ?)", (key, json.dumps(value, ensure_ascii=False)))

    # --- приглашения ------------------------------------------------------------
    def add_invite(self, inv: dict) -> Optional[int]:
        """Новое приглашение или None, если оно уже есть (дедуп по Message-ID)."""
        with self._lock:
            cur = self._conn.execute(
                'INSERT OR IGNORE INTO invites(message_id, item_id, kind, subject, organizer, start, "end", '
                "received_at, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (inv["message_id"], inv["item_id"], inv["kind"], inv.get("subject", ""),
                 inv.get("organizer") or inv.get("sender", ""), inv.get("start"), inv.get("end"),
                 inv["received_at"], json.dumps(inv, ensure_ascii=False), now_iso()))
            self._conn.commit()
            return cur.lastrowid if cur.rowcount else None

    def invites(self, status: Optional[str] = None, kind: Optional[str] = None, limit: int = 200) -> List[dict]:
        sql, args = "SELECT * FROM invites WHERE 1=1", []
        if status:
            sql += " AND status = ?"
            args.append(status)
        if kind:
            sql += " AND kind = ?"
            args.append(kind)
        sql += " ORDER BY received_at DESC LIMIT ?"
        args.append(limit)
        return [_invite_row(r) for r in self._q(sql, args)]

    def invite(self, iid: int) -> Optional[dict]:
        rows = self._q("SELECT * FROM invites WHERE id = ?", (iid,))
        return _invite_row(rows[0]) if rows else None

    def set_invite_status(self, iid: int, status: str) -> bool:
        if status not in INVITE_STATUSES:
            raise ValueError("Статус: " + ", ".join(INVITE_STATUSES))
        with self._lock:
            cur = self._conn.execute("UPDATE invites SET status = ? WHERE id = ?", (status, iid))
            self._conn.commit()
            return bool(cur.rowcount)

    def update_invite(self, iid: int, status: Optional[str], changes: dict) -> Optional[dict]:
        """Новый статус и поля приглашения (например, мой ответ)."""
        if status is not None and status not in INVITE_STATUSES:
            raise ValueError("Статус: " + ", ".join(INVITE_STATUSES))
        with self._lock:
            rows = self._conn.execute("SELECT data FROM invites WHERE id = ?", (iid,)).fetchall()
            if not rows:
                return None
            data = dict(json.loads(rows[0]["data"]), **changes)
            self._conn.execute("UPDATE invites SET status = COALESCE(?, status), data = ? WHERE id = ?",
                               (status, json.dumps(data, ensure_ascii=False), iid))
            self._conn.commit()
        return self.invite(iid)

    def invite_counts(self) -> Dict[str, int]:
        return {r["status"]: r["n"] for r in self._q("SELECT status, COUNT(*) AS n FROM invites GROUP BY status")}

    # --- ошибки сервисов ----------------------------------------------------------
    def record_service_error(self, source: str, message: str) -> None:
        self._q("INSERT INTO service_errors(source, message, at) VALUES (?, ?, ?)", (source, message[:2000], now_iso()))

    def resolve_service_errors(self, source: str) -> None:
        self._q("UPDATE service_errors SET resolved = 1 WHERE source = ? AND resolved = 0", (source,))

    def errors_last_day(self) -> Dict[str, int]:
        since = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(timespec="seconds")
        return {r["source"]: r["n"] for r in self._q(
            "SELECT source, COUNT(*) AS n FROM service_errors WHERE at >= ? GROUP BY source", (since,))}

    # --- локальный кэш данных Exchange (stale-while-revalidate) -------------------
    def cache_get(self, key: str) -> Optional[tuple]:
        """Возвращает (value, updated_at_epoch) или None."""
        rows = self._q("SELECT value, updated_at FROM cache WHERE key = ?", (key,))
        if not rows:
            return None
        try:
            return json.loads(rows[0]["value"]), float(rows[0]["updated_at"])
        except ValueError:
            return None

    def cache_set(self, key: str, value: Any, updated_at: Optional[float] = None) -> None:
        import time as _time
        ts = _time.time() if updated_at is None else float(updated_at)
        self._q("INSERT OR REPLACE INTO cache(key, value, updated_at) VALUES (?, ?, ?)",
                (key, json.dumps(value, ensure_ascii=False), ts))

    def cache_delete_prefix(self, *prefixes: str) -> None:
        with self._lock:
            for p in prefixes:
                self._conn.execute("DELETE FROM cache WHERE key LIKE ?", (p + "%",))
            self._conn.commit()

    def cache_prune(self, max_age_s: float = 7 * 86400) -> None:
        import time as _time
        self._q("DELETE FROM cache WHERE updated_at < ?", (_time.time() - max_age_s,))

    # --- постоянный кэш фото сотрудников (BLOB в SQLite) --------------------------
    def photo_get(self, email: str) -> Optional[tuple]:
        """Возвращает (bytes | None, content_type, updated_at) или None, если записи нет."""
        rows = self._q("SELECT data, content_type, updated_at FROM photos WHERE email = ?", (email.lower(),))
        if not rows:
            return None
        r = rows[0]
        return (bytes(r["data"]) if r["data"] is not None else None, r["content_type"], float(r["updated_at"]))

    def photo_set(self, email: str, data: Optional[bytes], content_type: str = "") -> None:
        import time as _time
        self._q("INSERT OR REPLACE INTO photos(email, data, content_type, updated_at) VALUES (?, ?, ?, ?)",
                (email.lower(), sqlite3.Binary(data) if data is not None else None, content_type, _time.time()))

    # --- история чата с ассистентом -----------------------------------------------
    def chat_messages(self, limit: int = 100) -> List[dict]:
        rows = self._q("SELECT * FROM chat_messages ORDER BY id DESC LIMIT ?", (limit,))
        out = []
        for r in reversed(rows):
            try:
                payload = json.loads(r["payload"] or "{}")
            except ValueError:
                payload = {}
            out.append({"id": r["id"], "role": r["role"], "kind": r["kind"], "text": r["text"],
                        "payload": payload, "created_at": r["created_at"]})
        return out

    def chat_message(self, mid: int) -> Optional[dict]:
        rows = self._q("SELECT * FROM chat_messages WHERE id = ?", (mid,))
        if not rows:
            return None
        r = rows[0]
        try:
            payload = json.loads(r["payload"] or "{}")
        except ValueError:
            payload = {}
        return {"id": r["id"], "role": r["role"], "kind": r["kind"], "text": r["text"],
                "payload": payload, "created_at": r["created_at"]}

    def add_chat_message(self, role: str, kind: str, text: str, payload: Optional[dict] = None) -> dict:
        ts = now_iso()
        p_str = json.dumps(payload or {}, ensure_ascii=False)
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO chat_messages(role, kind, text, payload, created_at) VALUES (?, ?, ?, ?, ?)",
                (role, kind, text, p_str, ts))
            self._conn.commit()
            mid = cur.lastrowid
        return {"id": mid, "role": role, "kind": kind, "text": text, "payload": payload or {}, "created_at": ts}

    def update_chat_message(self, mid: int, payload: dict, text: Optional[str] = None) -> Optional[dict]:
        p_str = json.dumps(payload, ensure_ascii=False)
        if text is None:
            self._q("UPDATE chat_messages SET payload = ? WHERE id = ?", (p_str, mid))
        else:
            self._q("UPDATE chat_messages SET payload = ?, text = ? WHERE id = ?", (p_str, text, mid))
        return self.chat_message(mid)

    def chat_messages_since(self, since: datetime, after_id: int = 0) -> List[dict]:
        """Сообщения чата, созданные не раньше since (и с id больше after_id), по порядку."""
        iso = since.astimezone(timezone.utc).isoformat(timespec="seconds")
        rows = self._q("SELECT id FROM chat_messages WHERE created_at >= ? AND id > ? ORDER BY id LIMIT 500",
                       (iso, after_id))
        return [m for m in (self.chat_message(r["id"]) for r in rows) if m]

    # --- журнал отладки: запросы к модели и выбор категорий -----------------------
    AI_LOG_KEEP = 1000

    def add_ai_log(self, kind: str, purpose: str, status: str, title: str, data: dict,
                   ms: Optional[int] = None, model: str = "") -> int:
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO ai_log(at, kind, purpose, status, ms, model, title, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (now_iso(), kind, purpose[:120], status, ms, (model or "")[:120], (title or "")[:300],
                 json.dumps(data, ensure_ascii=False, default=str)))
            lid = cur.lastrowid
            if lid % 50 == 0:  # не больше AI_LOG_KEEP записей: старые уходят
                self._conn.execute("DELETE FROM ai_log WHERE id <= ?", (lid - self.AI_LOG_KEEP,))
            self._conn.commit()
        return lid

    def ai_logs(self, kind: str = "", status: str = "", q: str = "", before: Optional[int] = None,
                limit: int = 100) -> List[dict]:
        sql, args = "SELECT id, at, kind, purpose, status, ms, model, title FROM ai_log WHERE 1=1", []
        if kind:
            sql += " AND kind = ?"
            args.append(kind)
        if status:
            sql += " AND status = ?"
            args.append(status)
        if q:
            sql += " AND (title LIKE ? OR purpose LIKE ? OR data LIKE ?)"
            args += ["%{}%".format(q)] * 3
        if before:
            sql += " AND id < ?"
            args.append(before)
        sql += " ORDER BY id DESC LIMIT ?"
        args.append(limit)
        return [dict(r) for r in self._q(sql, args)]

    def ai_log(self, lid: int) -> Optional[dict]:
        rows = self._q("SELECT * FROM ai_log WHERE id = ?", (lid,))
        if not rows:
            return None
        out = dict(rows[0])
        out["data"] = json.loads(out["data"] or "{}")
        return out

    def ai_log_counts(self) -> Dict[str, int]:
        rows = self._q("SELECT kind, status, COUNT(*) AS n FROM ai_log GROUP BY kind, status")
        out = {"all": 0, "llm": 0, "category": 0, "error": 0}
        for r in rows:
            out["all"] += r["n"]
            out[r["kind"]] = out.get(r["kind"], 0) + r["n"]
            if r["status"] == "error":
                out["error"] += r["n"]
        return out

    def clear_ai_log(self) -> None:
        self._q("DELETE FROM ai_log")

    def clear_chat(self) -> None:
        self._q("DELETE FROM chat_messages")

    # --- мои контакты: все, кого я находил, приглашал и кто меня приглашал -----------
    def contacts_upsert(self, people: List[dict], source: str) -> None:
        """Запоминает людей; ФИО, должность и отдел обновляются, только если пришли непустыми."""
        import time as _time
        now = _time.time()
        with self._lock:
            for p in people:
                email = (p.get("email") or "").strip().lower()
                if "@" not in email or len(email) > 254:
                    continue
                name, title, dept = ((p.get(k) or "").strip()[:200] for k in ("name", "title", "department"))
                if name.lower() == email:
                    name = ""
                self._conn.execute(
                    "INSERT INTO contacts(email, name, title, department, source, updated_at) VALUES (?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(email) DO UPDATE SET name = CASE WHEN excluded.name != '' THEN excluded.name ELSE name END, "
                    "title = CASE WHEN excluded.title != '' THEN excluded.title ELSE title END, "
                    "department = CASE WHEN excluded.department != '' THEN excluded.department ELSE department END, "
                    "updated_at = excluded.updated_at",
                    (email, name, title, dept, source, now))
            self._conn.commit()

    def contact_used(self, email: str, name: str = "") -> None:
        """С человеком только что ставили встречу — он поднимается выше в подсказках."""
        import time as _time
        self.contacts_upsert([{"email": email, "name": name}], "chat")
        self._q("UPDATE contacts SET uses = uses + 1, last_used = ? WHERE email = ?", (_time.time(), email.strip().lower()))

    def contact_delete(self, email: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM contacts WHERE email = ?", (email.strip().lower(),))
            self._conn.commit()
            return cur.rowcount > 0

    def contacts_search(self, query: str = "", limit: int = 10) -> List[dict]:
        """Поиск по началу слов ФИО или адреса, без учёта регистра и «ё». Падеж не мешает:
        «Лыковым», «Петровой» находят «Лыков», «Петрова». Сначала те, с кем чаще ставили встречи."""
        words = [w for w in (query or "").lower().replace("ё", "е").replace("/", " ").split() if w]
        rows = self._q("SELECT * FROM contacts ORDER BY uses DESC, last_used DESC, name LIMIT 5000")
        exact, near = [], []  # «Лыкова» — сначала Лыкова, а уже потом Лыков по основе «Лыко»
        for r in rows:
            local = r["email"].split("@")[0]
            hay = (r["name"] or "").lower().replace("ё", "е").split() + [r["email"], local] + local.split(".")
            if not all(any(_prefix(h, w) for h in hay) for w in words):
                continue
            person = {"email": r["email"], "name": r["name"] or r["email"], "title": r["title"],
                      "department": r["department"], "source": "contacts", "uses": r["uses"]}
            (exact if all(any(h.startswith(w) for h in hay) for w in words) else near).append(person)
            if len(exact) >= limit:
                break
        return (exact + near)[:limit]


def _prefix(token: str, word: str) -> bool:
    """token начинается с word — или с его основы без падежного окончания (для слов от 6 букв)."""
    if token.startswith(word):
        return True
    return len(word) >= 6 and not any(c in word for c in "@.") and token.startswith(word[:-2])


def _invite_row(row: sqlite3.Row) -> dict:
    data = json.loads(row["data"])
    data.update(id=row["id"], status=row["status"], stored_at=row["created_at"])
    return data
