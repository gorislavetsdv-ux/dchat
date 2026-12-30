#!/usr/bin/env bash
# chat-update.sh — обновление чата (dchat) из GitHub-репо.
#
# Как работает: скачивает свежий install-vps.sh из репо, достаёт из него
# вшитый messenger.js, ДОБАВЛЯЕТ фичи патчером смайлов (если тот лежит рядом),
# и сверяет результат с текущим /opt/chat/messenger.js.
# Совпадает — ничего не делает (идемпотентно). Отличается — бэкап, атомарная
# замена, рестарт. При падении сервиса после рестарта печатает команду отката.
#
# Запуск:
#   sudo bash chat-update.sh            — проверить и обновить при отличии
#   sudo bash chat-update.sh --status   — сравнить хэши локального и нового
#   sudo bash chat-update.sh --cron     — автопроверка каждые 15 минут (cron.d)
#   sudo bash chat-update.sh --uninstall-cron — убрать автопроверку
set -euo pipefail

CHAT_DIR="${CHAT_DIR:-/opt/chat}"
REPO_RAW="${REPO_RAW:-https://raw.githubusercontent.com/gorislavetsdv-ux/dchat/main/install-vps.sh}"
KEEP_BACKUPS=3
CRON_FILE="${CRON_FILE:-/etc/cron.d/dchat-update}"

if [ "${REQUIRE_ROOT:-1}" = "1" ] && [ "$(id -u)" != "0" ]; then
  echo "Запускай через sudo: sudo bash $0 $*" >&2; exit 1
fi

die() { echo "ОШИБКА: $*" >&2; exit 1; }
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

case "${1:-update}" in
  --cron)
    [ -f "$CRON_FILE" ] && { echo "Автопроверка уже установлена: $CRON_FILE"; exit 0; }
    cat > "$CRON_FILE" <<CRONEOF
# Автообновление dchat из GitHub (добавлено chat-update.sh --cron)
*/15 * * * * root /bin/bash $CHAT_DIR/chat-update.sh >> $CHAT_DIR/update.log 2>&1
CRONEOF
    chmod 644 "$CRON_FILE"
    echo "Автопроверка каждые 15 минут установлена: $CRON_FILE"
    echo "Лог: $CHAT_DIR/update.log. Убрать: sudo bash $0 --uninstall-cron"
    exit 0
    ;;
  --uninstall-cron)
    rm -f "$CRON_FILE"
    echo "Автопроверка удалена."
    exit 0
    ;;
  --status) ;;
  update) ;;
  *) echo "Неизвестный аргумент: $1 (см. шапку скрипта)" >&2; exit 1 ;;
esac

[ -f "$CHAT_DIR/messenger.js" ] || die "нет $CHAT_DIR/messenger.js — сначала запусти install-vps.sh"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

curl -fsSL --retry 3 --connect-timeout 15 "$REPO_RAW" -o "$tmp/install.sh" \
  || die "не смог скачать $REPO_RAW"
grep -q '^# BEGIN_MESSENGER$' "$tmp/install.sh" && grep -q '^# END_MESSENGER$' "$tmp/install.sh" \
  || die "в install-vps.sh нет блока BEGIN_MESSENGER — репо не готово?"
awk '/^# BEGIN_MESSENGER$/{f=1;next} /^# END_MESSENGER$/{f=0} f' "$tmp/install.sh" \
  | base64 -d > "$tmp/messenger.js" 2>/dev/null \
  || die "блок messenger.js не декодируется — файл в репо битый?"
command -v node >/dev/null 2>&1 && node --check "$tmp/messenger.js" \
  || die "скачанный messenger.js не проходит node --check — не устанавливаю"

# фичи патчера накатываются на скачанную версию ДО сравнения — иначе
# репо-база без фич бесконечно отличалась бы от пропатченного локального файла
PATCHER=""
for cand in "$CHAT_DIR/smiles-patch.py" "$(cd "$(dirname "$0")" && pwd)/smiles-patch.py" "$HOME/smiles-patch.py"; do
  [ -f "$cand" ] && { PATCHER="$cand"; break; }
done
if [ -n "$PATCHER" ] && command -v python3 >/dev/null 2>&1; then
  log "применяю фичи патчером: $PATCHER"
  python3 "$PATCHER" "$tmp/messenger.js" \
    || log "ВНИМАНИЕ: патчер завершился с ошибкой — продолжаю с текущим состоянием блока"
else
  log "патчер smiles-patch.py не найден рядом — фичи берутся только из репо"
fi

cur_hash=$(md5sum "$CHAT_DIR/messenger.js" | cut -d' ' -f1)
new_hash=$(md5sum "$tmp/messenger.js" | cut -d' ' -f1)

if [ "${1:-update}" = "--status" ]; then
  echo "локальный:  $cur_hash  ($CHAT_DIR/messenger.js)"
  echo "новый:      $new_hash  (репо + патчер)"
  if [ "$cur_hash" = "$new_hash" ]; then echo "версии совпадают."; else echo "версии РАЗЛИЧАЮТСЯ — запусти: sudo bash $0"; fi
  exit 0
fi

if [ "$cur_hash" = "$new_hash" ]; then
  log "актуально ($new_hash)"
  exit 0
fi

mkdir -p "$CHAT_DIR/backups"
cp -a "$CHAT_DIR/messenger.js" "$CHAT_DIR/backups/messenger.js.$(date +%Y%m%d-%H%M%S).bak"
ls -1t "$CHAT_DIR/backups"/messenger.js.*.bak 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | xargs -r rm -f

perm=$(stat -c %a "$CHAT_DIR/messenger.js")
own=$(stat -c %U:%G "$CHAT_DIR/messenger.js")
cp "$tmp/messenger.js" "$CHAT_DIR/.messenger.js.new"
chmod "$perm" "$CHAT_DIR/.messenger.js.new"
chown "$own" "$CHAT_DIR/.messenger.js.new"
mv -f "$CHAT_DIR/.messenger.js.new" "$CHAT_DIR/messenger.js"

log "обновлено: $cur_hash -> $new_hash (бэкап в $CHAT_DIR/backups/)"
systemctl restart chat
sleep 1
if systemctl is-active --quiet chat; then
  log "сервис chat перезапущен, всё живо"
else
  echo "ОШИБКА: сервис chat не поднялся после рестарта!" >&2
  echo "Восстанови бэкап: sudo cp $CHAT_DIR/backups/$(ls -1t $CHAT_DIR/backups | head -1) $CHAT_DIR/messenger.js && sudo systemctl restart chat" >&2
  exit 1
fi
