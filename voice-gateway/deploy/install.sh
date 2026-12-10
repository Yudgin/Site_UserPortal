#!/usr/bin/env bash
# Установка голосового шлюза на VPS (Ubuntu 24.04, от root). Повторный запуск безопасен: готовое пропускается.
#   scp voice-gateway/deploy/install.sh root@<vps>:/root/ && ssh root@<vps> bash /root/install.sh [ref]
# ref — ветка / тег / коммит из GitHub (по умолчанию — ветка развёртывания ниже).
#
# Что делает: пакеты сборки; swap 2 ГБ (если swap нет); Node 24 (архив nodejs.org, сверка SHA-256) в /opt/node; pjproject 2.17 из исходников
# (сверка SHA-256, без видео/звуковых карт/TLS) в /opt/pjproject-2.17; системный пользователь voicegw; код — частичный
# клон публичного репозитория в /opt/runferry-voice-gateway/app (только voice-gateway/ и server/); затем update.sh
# (npm ci в server/, сборка движка), служба systemd (включена, НЕ запущена), правила ufw (firewall.sh), автообновления
# ночью и перезапуск шлюза после обновления библиотек только без звонков (maintenance.sh).
# Чего НЕ делает: ключ сервисного аккаунта, ai-elevenlabs.json, записи фраз, файл окружения с настоящими номерами —
# это шаги владельца/сессии, см. «Запуск на VPS» в voice-gateway/README.md.
set -euo pipefail

REF="${1:-origin/claude/voice-gw-vps-a02381}"
REPO_URL=https://github.com/Yudgin/Site_UserPortal.git
BASE=/opt/runferry-voice-gateway
APP=$BASE/app
ETC=/etc/runferry-voice-gateway
STATE=/var/lib/runferry-voice-gateway
SVC_USER=voicegw
UNIT=runferry-voice-gateway

NODE_VERSION=v24.23.0
NODE_SHA256=2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369 # node-v24.23.0-linux-x64.tar.xz
PJ_VERSION=2.17
PJ_SHA256=065fe06c06788d97c35f563796d59f00ce52fe9558a52d7b490a042a966facce # тот же архив, что у Homebrew на Mac
PJ_PREFIX=/opt/pjproject-$PJ_VERSION

[ "$(id -u)" = 0 ] || { echo "нужен root" >&2; exit 1; }
[ "$(uname -m)" = x86_64 ] || { echo "сборка рассчитана на x86_64, здесь $(uname -m)" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

say "пакеты сборки"
export DEBIAN_FRONTEND=noninteractive
apt-get -o DPkg::Lock::Timeout=300 install -y -q --no-install-recommends \
  build-essential pkg-config git ca-certificates curl xz-utils lsof tcpdump >/dev/null
echo "ok"

say "swap 2 ГБ (подстраховка: 2 ГБ ОЗУ на шлюз, WireGuard и tinyproxy; всплески — npm ci, сборка)"
if [ -n "$(swapon --noheadings --show=NAME)" ]; then
  echo "уже есть: $(swapon --noheadings --show=NAME,SIZE | tr '\n' ' ')"
else
  [ -f /swapfile ] || { fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap -L swap /swapfile >/dev/null; }
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  systemctl daemon-reload
  echo "включён"
fi
printf '%s\n' '# runferry: swap как подстраховка, ОЗУ в приоритете' 'vm.swappiness=10' > /etc/sysctl.d/90-runferry-swap.conf
sysctl -q -p /etc/sysctl.d/90-runferry-swap.conf

say "Node $NODE_VERSION"
if [ "$(/opt/node/bin/node -v 2>/dev/null || true)" = "$NODE_VERSION" ]; then
  echo "уже стоит"
else
  f=node-$NODE_VERSION-linux-x64.tar.xz
  curl -fsSL --retry 3 -o "$WORK/$f" "https://nodejs.org/dist/$NODE_VERSION/$f"
  echo "$NODE_SHA256  $WORK/$f" | sha256sum -c --quiet -
  tar -xJf "$WORK/$f" -C /opt
  chown -R root:root "/opt/node-$NODE_VERSION-linux-x64"
  ln -sfn "/opt/node-$NODE_VERSION-linux-x64" /opt/node
  /opt/node/bin/node -v
fi

say "pjproject $PJ_VERSION → $PJ_PREFIX"
if [ -f "$PJ_PREFIX/lib/pkgconfig/libpjproject.pc" ]; then
  echo "уже собран"
else
  curl -fsSL --retry 3 -o "$WORK/pj.tar.gz" "https://github.com/pjsip/pjproject/archive/refs/tags/$PJ_VERSION.tar.gz"
  echo "$PJ_SHA256  $WORK/pj.tar.gz" | sha256sum -c --quiet -
  tar -xzf "$WORK/pj.tar.gz" -C "$WORK"
  log=/var/log/runferry-pjproject-build.log
  echo "сборка 5–15 мин на 1 vCPU, лог: $log"
  # Звук — null-устройство (движок играет/пишет WAV и гонит звук в сокет), видео и TLS не нужны: SIP по UDP.
  # Консольный pjsua ставится для проверок движка (voice-gateway/engine/smoke-test.sh, PJSUA=$PJ_PREFIX/bin/pjsua).
  # Шаги через && — set -e внутри условия if не действует.
  if ! (
    cd "$WORK/pjproject-$PJ_VERSION" &&
    ./configure --prefix="$PJ_PREFIX" --disable-video --disable-sound --disable-ssl \
      --disable-libyuv --disable-libwebrtc --disable-opencore-amr --disable-silk --disable-opus --disable-bcg729 \
      --disable-v4l2 --disable-ffmpeg --disable-sdl --disable-openh264 CFLAGS='-O2 -fPIC' CXXFLAGS='-O2 -fPIC' &&
    make dep && make && make install &&
    install -D -m 0755 pjsip-apps/bin/pjsua-* "$PJ_PREFIX/bin/pjsua"
  ) >"$log" 2>&1; then
    tail -30 "$log" >&2
    echo "сборка pjproject не удалась, полный лог: $log" >&2
    exit 1
  fi
  echo "собран"
fi

say "пользователь $SVC_USER и каталоги"
id -u "$SVC_USER" >/dev/null 2>&1 || useradd --system --home-dir "$STATE" --no-create-home --shell /usr/sbin/nologin "$SVC_USER"
install -d -m 0755 -o root -g root "$BASE" "$BASE/prompts"
install -d -m 0750 -o root -g "$SVC_USER" "$ETC"
install -d -m 0700 -o "$SVC_USER" -g "$SVC_USER" "$STATE"
echo "ok"

say "код $REPO_URL ($REF)"
if [ ! -d "$APP/.git" ]; then
  git clone --quiet --filter=blob:none --no-checkout "$REPO_URL" "$APP"
  git -C "$APP" sparse-checkout set --cone voice-gateway server
fi
git -C "$APP" fetch --quiet --prune origin
git -C "$APP" checkout --quiet --detach "$(git -C "$APP" rev-parse --verify "$REF^{commit}")"
git -C "$APP" log -1 --format='%h %s'

say "зависимости и движок"
bash "$APP/voice-gateway/deploy/update.sh" --no-restart "$REF"

say "служба $UNIT"
install -m 0644 "$APP/voice-gateway/deploy/$UNIT.service" "/etc/systemd/system/$UNIT.service"
if [ ! -f "$ETC/voice-gateway.env" ]; then
  install -m 0640 -o root -g "$SVC_USER" "$APP/voice-gateway/deploy/voice-gateway.env.example" "$ETC/voice-gateway.env"
  echo "создан $ETC/voice-gateway.env из шаблона — впишите тестовые номера (VG_ALLOWED_CALLERS)"
fi
systemctl daemon-reload
systemctl enable "$UNIT" >/dev/null 2>&1
echo "включена (запуск при загрузке), сейчас: $(systemctl is-active "$UNIT" || true)"

say "файрвол"
bash "$APP/voice-gateway/deploy/firewall.sh"

say "автообновления ночью; шлюз после обновления библиотек — перезапуск без звонков"
bash "$APP/voice-gateway/deploy/maintenance.sh"

say "дальше вручную"
cat <<EOF
1. Ключ сервисного аккаунта voice-gateway-vps → $ETC/gcp-sa.json (владелец $SVC_USER, права 0600).
2. Агент ElevenLabs: ai-elevenlabs.json с Mac → $STATE/data/ai-elevenlabs.json ($SVC_USER, 0600; папка data 0700).
3. Записи фраз: runferry-briefs/telephony/voice-prompts/wav-8k/mila/*.wav → $BASE/prompts/mila/.
4. Проверить $ETC/voice-gateway.env (номера, режим).
5. Остановить шлюз на Mac (одна регистрация на линии!), затем: systemctl start $UNIT; journalctl -u $UNIT -f
EOF
