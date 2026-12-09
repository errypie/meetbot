"""Запуск из корня репозитория:  python3 -m meetbot [--fake]"""
from __future__ import annotations

import argparse
import os
from http.server import ThreadingHTTPServer


def main():
    env = os.environ.get
    ap = argparse.ArgumentParser(description="Ассистент встреч: календарь Exchange и модель GigaCode")
    ap.add_argument("--port", type=int, default=int(env("MEETBOT_PORT", "8780")))
    ap.add_argument("--data-dir", default=env("MEETBOT_DATA", "./meet_data"), help="каталог базы")
    ap.add_argument("--fake", action="store_true", help="тестовый календарь вместо Exchange")
    ap.add_argument("-v", "--verbose", action="store_true", help="писать каждый запрос")
    args = ap.parse_args()

    from .app import Handler
    from .db import Database
    from .worker import Worker

    os.makedirs(args.data_dir, mode=0o700, exist_ok=True)
    db = Database(os.path.join(args.data_dir, "meet.db"))
    factory = None
    if args.fake:
        from .fake import FakeCalendar
        fake = FakeCalendar()
        factory = lambda: fake  # noqa: E731
    worker = Worker(db, factory)
    if worker.import_gigacode_login():
        print("meetbot: взят вход в GigaCode, уже выполненный на этой машине", flush=True)
    login = worker.autofill_gigacode_login()
    if login:
        print("meetbot: логин GigaCode — {} (из учётной записи этой машины)".format(login), flush=True)
    Handler.worker = worker
    Handler.quiet = not args.verbose
    httpd = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    httpd.daemon_threads = True
    worker.start()
    print("meetbot: http://127.0.0.1:{}/api  ({}, данные: {})".format(
        httpd.server_port, "тестовый календарь" if args.fake else "Exchange", os.path.abspath(args.data_dir)),
        flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nостановлен", flush=True)


if __name__ == "__main__":
    main()
