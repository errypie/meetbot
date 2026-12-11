#!/usr/bin/env bash
# Установка meetbot на Linux без root: сервис работает как systemd --user.
set -Eeuo pipefail

# Не печатаем команду целиком: в аргументах и URL могут быть учётные данные.
trap 'status=$?; printf "Ошибка: install.sh, строка %s, код %s\n" "$LINENO" "$status" >&2' ERR

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}"
UNIT_DIR="$CONFIG_DIR/systemd/user"
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/eva-logs"
DEFAULT_PORT=8780
DEFAULT_GIT_BASE="https://github.com/errypie"

usage() {
    cat <<'EOF'
Использование: ./install.sh [параметры]
   или:        wget -qO- https://raw.githubusercontent.com/errypie/meetbot/main/install.sh | bash -s -- [параметры]

Запуск из клона meetbot: сервис ставится из текущей папки, адрес берётся из origin.
Запуск одной командой / отдельным файлом: репозиторий ставится в --root (по умолчанию с GitHub).

  --git-base URL    адрес группы или репозитория meetbot (по умолчанию https://github.com/errypie)
  --root DIR        куда ставить (по умолчанию рядом с meetbot или /home/work/<пользователь>)
  --port PORT       порт веб-интерфейса и API (по умолчанию 8780)
  --pip-index URL   внутреннее зеркало пакетов
  --update          обновить репозиторий и зависимости
  --uninstall       остановить и удалить сервис, код и данные остаются
  -h, --help        эта справка
EOF
}

say() { printf '\n==> %s\n' "$*"; }
warn() { printf 'Внимание: %s\n' "$*" >&2; }
die() { printf 'Ошибка: %s\n' "$*" >&2; exit 1; }

# Рабочая папка в /home/work. Её имя может быть как полным доменным логином (user@sigma.example.ru),
# так и коротким (без DOMAIN\ и @домен), поэтому проверяем точные варианты и ищем свою папку в /home/work.
# Пусто — не нашли однозначно, нужен --root.
default_root() {
    local work_dir=${1:-/home/work}
    local raw short home_base cand d base low_base low_short
    local matched=() domain_owned=() domain_writable=() owned=()
    raw=$(id -un)
    home_base=$(basename "${HOME%/}")
    short=${raw##*\\}
    short=${short%%@*}

    case "${HOME%/}" in
        "$work_dir"/*)
            if [ -d "$HOME" ] && [ -w "$HOME" ]; then
                printf '%s' "${HOME%/}"
                return 0
            fi ;;
    esac

    for cand in "$raw" "$home_base" "$short"; do
        [ -n "$cand" ] || continue
        if [ -d "$work_dir/$cand" ] && [ -w "$work_dir/$cand" ]; then
            printf '%s' "$work_dir/$cand"
            return 0
        fi
    done

    if [ -d "$work_dir" ]; then
        low_short=$(printf '%s' "$short" | tr '[:upper:]' '[:lower:]')
        for d in "$work_dir"/*/; do
            [ -d "$d" ] && [ -w "$d" ] || continue
            d=${d%/}
            base=${d##*/}
            low_base=$(printf '%s' "$base" | tr '[:upper:]' '[:lower:]')
            if [ -n "$low_short" ] && { [ "${low_base%%@*}" = "$low_short" ] || [ "${low_base##*@}" = "$low_short" ]; }; then
                matched+=("$d")
            fi
            if [[ "$base" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+\.[A-Za-z]{2,}$ ]] || \
               [[ "$base" =~ ^[A-Za-z0-9._-]+\.[A-Za-z]{2,}@[A-Za-z0-9._-]+$ ]]; then
                domain_writable+=("$d")
                [ -O "$d" ] && domain_owned+=("$d")
            fi
            [ -O "$d" ] && owned+=("$d")
        done
        if [ "${#matched[@]}" = 1 ]; then
            printf '%s' "${matched[0]}"
        elif [ "${#domain_owned[@]}" = 1 ]; then
            printf '%s' "${domain_owned[0]}"
        elif [ "${#domain_writable[@]}" = 1 ]; then
            printf '%s' "${domain_writable[0]}"
        elif [ "${#owned[@]}" = 1 ]; then
            printf '%s' "${owned[0]}"
        fi
        return 0  # пустой результат позволит main показать подсказку про --root
    fi
    printf '%s' "$HOME/meetbot-app"
}

# Где уже стоит сервис: папки и порт из файла systemd. Обновление и повторный запуск идут туда же,
# иначе сервис переключился бы на новую пустую копию и данные в meet_data выглядели бы пропавшими.
PREV_MEET="" PREV_ENV="" PREV_PORT=""
read_installed() {
    local unit=$UNIT_DIR/meetbot.service
    [ -f "$unit" ] || return 0
    PREV_MEET=$(sed -n 's/^WorkingDirectory=//p' "$unit" | head -n 1)
    PREV_ENV=$(sed -n 's/^EnvironmentFile=-\{0,1\}//p' "$unit" | head -n 1)
    PREV_ENV=${PREV_ENV%/*}
    PREV_PORT=$(python3 - "$unit" <<'PY' || true
import shlex, sys
line = next((l[len("ExecStart="):] for l in open(sys.argv[1], encoding="utf-8") if l.startswith("ExecStart=")), "")
try:
    args = [a.replace("%%", "%").replace("$$", "$") for a in shlex.split(line)]
except ValueError:
    args = []
i = args.index("--port") + 1 if "--port" in args else len(args)
print(args[i] if i < len(args) else "")
PY
)
}

# Кавычки для ExecStart: у systemd свои спецсимволы % и $.
unit_quote() {
    local s=$1
    s=${s//\\/\\\\}
    s=${s//\"/\\\"}
    s=${s//%/%%}
    s=${s//\$/\$\$}
    printf '"%s"' "$s"
}

env_line() {
    local s=$2
    s=${s//\\/\\\\}
    s=${s//\"/\\\"}
    printf '%s="%s"\n' "$1" "$s"
}

check_systemd() {
    command -v systemctl >/dev/null || die "нужен Linux с systemd"
    export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
    systemctl --user show-environment >/dev/null 2>&1 ||
        die "systemd --user недоступен. Запустите скрипт в обычном входе в систему, а не через su или sudo"
}

# Пароль git спрашивается один раз и живёт только в памяти, на диск не попадает.
start_credential_cache() {
    GIT_OPTS=()
    if [ -z "$(git config --get-all credential.helper || true)" ]; then
        GIT_OPTS=(-c "credential.helper=cache --timeout=900")
        trap 'git credential-cache exit >/dev/null 2>&1 || true' EXIT
    fi
}

fetch_repo() {
    local name=$1 dir=$2
    if [ -d "$dir/.git" ]; then
        if [ "$UPDATE" = 1 ]; then
            say "Обновляю $name"
            git ${GIT_OPTS[@]+"${GIT_OPTS[@]}"} -C "$dir" pull --ff-only
        fi
    elif [ -e "$dir" ]; then
        die "$dir уже существует, но это не git-репозиторий"
    else
        [ -n "$GIT_BASE" ] || die "не знаю, откуда скачать $name: укажите --git-base"
        say "Скачиваю $name"
        git ${GIT_OPTS[@]+"${GIT_OPTS[@]}"} clone "$GIT_BASE/$name.git" "$dir"
    fi
}

make_venv() {
    local venv=$1
    python3 -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>/dev/null || die "нужен python3 версии 3.9 или новее"
    [ -x "$venv/bin/python" ] && return
    say "Создаю окружение Python"
    python3 -m venv "$venv" >/dev/null 2>&1 && return
    rm -rf "$venv"  # без python3-venv остаётся неполный каталог
    python3 -m pip install --user virtualenv && python3 -m virtualenv "$venv" ||
        die "не удалось создать окружение: нет python3-venv и virtualenv"
}

write_env() {
    mkdir -p "$ENV_DIR"
    chmod 700 "$ENV_DIR"
    local name value bypass
    (
        umask 077
        {
            echo "# Создаётся install.sh и перезаписывается при каждом запуске. Свои значения пишите в local.env."
            env_line PATH "$PATH"
            for name in HTTP_PROXY HTTPS_PROXY http_proxy https_proxy NODE_EXTRA_CA_CERTS SSL_CERT_FILE REQUESTS_CA_BUNDLE; do
                value=${!name:-}
                [ -z "$value" ] || env_line "$name" "$value"
            done
            # Локальные адреса должны ходить напрямую, мимо корпоративного прокси
            bypass=${NO_PROXY:-${no_proxy:-}}
            case ",$bypass," in
                *,127.0.0.1,*) ;;
                *) bypass="${bypass:+$bypass,}127.0.0.1" ;;
            esac
            case ",$bypass," in
                *,localhost,*) ;;
                *) bypass="${bypass:+$bypass,}localhost" ;;
            esac
            env_line NO_PROXY "$bypass"
            env_line no_proxy "$bypass"
        } > "$ENV_DIR/install.env"
        [ -e "$ENV_DIR/local.env" ] || echo "# Свои переменные окружения для meetbot: ИМЯ=\"значение\"" > "$ENV_DIR/local.env"
    )
}

systemd_log_mode() {
    local ver
    ver=$(systemctl --version 2>/dev/null | head -n 1 | sed -n 's/^systemd \([0-9][0-9]*\).*/\1/p')
    if [ -n "$ver" ] && [ "$ver" -lt 240 ]; then
        printf 'file'
    else
        printf 'append'
    fi
}

write_unit() {
    local python=$1 meet_dir=$2 port=$3
    local log_mode log_file
    mkdir -p "$UNIT_DIR" || die "нет прав на $UNIT_DIR: systemd --user читает сервисы только оттуда"
    mkdir -p "$LOG_DIR"
    chmod 700 "$LOG_DIR"
    log_mode=$(systemd_log_mode)
    log_file="$LOG_DIR/meetbot.log"

    cat > "$UNIT_DIR/meetbot.service" <<EOF
[Unit]
Description=meetbot — ассистент встреч

[Service]
WorkingDirectory=$meet_dir
EnvironmentFile=$ENV_DIR/install.env
EnvironmentFile=-$ENV_DIR/local.env
Environment=PYTHONUNBUFFERED=1
Environment=KRB5CCNAME=KCM:
ExecStart=$(unit_quote "$python") -m meetbot --port $port
StandardOutput=$log_mode:$log_file
StandardError=$log_mode:$log_file
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
UMask=0077

[Install]
WantedBy=default.target
EOF
}

wait_port() {
    local python=$1 port=$2
    "$python" - "$port" <<'PY'
import socket, sys, time
for _ in range(40):
    try:
        socket.create_connection(("127.0.0.1", int(sys.argv[1])), 1).close()
        sys.exit(0)
    except OSError:
        time.sleep(0.5)
sys.exit(1)
PY
}

uninstall() {
    check_systemd
    systemctl --user disable --now meetbot.service 2>/dev/null || true
    rm -f "$UNIT_DIR/meetbot.service"
    systemctl --user daemon-reload
    say "Сервис удалён. Код, база встреч и секреты остались на месте"
}

main() {
    GIT_BASE="" ROOT="" PORT="" UPDATE=0
    while [ $# -gt 0 ]; do
        case $1 in
            --git-base|--root|--port|--pip-index)
                [ $# -ge 2 ] || die "для $1 нужно значение"
                case $1 in
                    --git-base)
                        GIT_BASE=${2%/}
                        GIT_BASE=${GIT_BASE%/meetbot.git}
                        GIT_BASE=${GIT_BASE%/meetbot} ;;
                    --root) ROOT=$2 ;;
                    --port) PORT=$2 ;;
                    --pip-index) export PIP_INDEX_URL=$2 ;;
                esac
                shift 2 ;;
            --update) UPDATE=1; shift ;;
            --uninstall) uninstall; return ;;
            -h|--help) usage; return ;;
            *) usage >&2; die "неизвестный параметр $1" ;;
        esac
    done

    say "Проверяю окружение для установки meetbot"
    [ "$(id -u)" != 0 ] || die "запускайте без sudo: root не нужен"
    check_systemd
    command -v git >/dev/null || die "нужен git"

    local self_dir="" meet_dir origin
    if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]:-}" ]; then
        self_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
    fi
    read_installed
    if [ -n "$PREV_MEET" ] && [ -f "$PREV_MEET/meetbot/__main__.py" ] && [ -z "$ROOT" ]; then
        # сервис уже стоит: работаем с его папкой, откуда бы ни запустили скрипт
        meet_dir=$PREV_MEET
        ROOT=$(dirname "$PREV_MEET")
        if [ -n "$self_dir" ] && [ "$self_dir" != "$PREV_MEET" ]; then
            echo "Сервис работает из $PREV_MEET — обновляю его, а не копию в $self_dir"
        fi
        PORT=${PORT:-$PREV_PORT}
        origin=$(git -C "$meet_dir" remote get-url origin 2>/dev/null || true)
        GIT_BASE=${GIT_BASE:-${origin%/*}}
    elif [ -n "$self_dir" ] && [ -f "$self_dir/meetbot/__main__.py" ]; then
        meet_dir=$self_dir
        ROOT=${ROOT:-$(dirname "$self_dir")}
        origin=$(git -C "$self_dir" remote get-url origin 2>/dev/null || true)
        GIT_BASE=${GIT_BASE:-${origin%/*}}
    else
        ROOT=${ROOT:-$(default_root)}
        [ -n "$ROOT" ] || die "не понял, какая папка в /home/work ваша: укажите --root /home/work/<папка>"
        meet_dir=$ROOT/meetbot
        GIT_BASE=${GIT_BASE:-$DEFAULT_GIT_BASE}
    fi
    PORT=${PORT:-$DEFAULT_PORT}
    case $PORT in
        ''|*[!0-9]*) die "порт должен быть числом: $PORT" ;;
    esac
    [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || die "порт должен быть от 1024 до 65535: $PORT"

    mkdir -p "$ROOT" || die "нет прав на $ROOT: укажите --root с папкой, куда вы можете писать"
    ROOT=$(cd "$ROOT" && pwd)
    # Отдельный каталог конфига, чтобы не пересекаться с mail-tools в общем $ROOT/config
    ENV_DIR=$ROOT/meetbot-config
    if [ "$meet_dir" = "$PREV_MEET" ]; then
        ENV_DIR=${PREV_ENV:-$ENV_DIR}
    elif [ -n "$PREV_MEET" ]; then
        warn "сервис переключается с $PREV_MEET на $meet_dir. База и настройки из $PREV_MEET/meet_data не переносятся"
    fi
    echo "Код: $meet_dir"
    echo "Данные: $meet_dir/meet_data"

    start_credential_cache
    fetch_repo meetbot "$meet_dir"

    local venv=$meet_dir/.venv
    make_venv "$venv"
    say "Ставлю зависимости"
    "$venv/bin/python" -m pip install --quiet --no-cache-dir -r "$meet_dir/requirements.txt"

    say "Настраиваю systemd --user"
    write_env
    write_unit "$venv/bin/python" "$meet_dir" "$PORT"
    systemctl --user daemon-reload
    systemctl --user enable meetbot.service
    systemctl --user restart meetbot.service

    wait_port "$venv/bin/python" "$PORT" ||
        die "meetbot не запустился. Журнал: journalctl --user -u meetbot -n 50"

    cat <<EOF

Готово.
  meetbot:   http://127.0.0.1:$PORT
  Код:       $meet_dir
  Данные:    $meet_dir/meet_data
  Окружение: $ENV_DIR/local.env

GigaCode встроен в meetbot — отдельный сервис не нужен (вход в «Настройки → GigaCode»).
Журнал:    journalctl --user -u meetbot -f
Состояние: systemctl --user status meetbot
EOF
}

main "$@"
