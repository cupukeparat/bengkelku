#!/usr/bin/env bash
# Memasang atau memperbarui Bengkel MUHIKU di VPS Ubuntu/Debian. Jalankan sebagai root.
#   bash install.sh                      -> http://IP:3000 (tanpa HTTPS, untuk percobaan)
#   bash install.sh bengkel.domain.com   -> https://bengkel.domain.com
# Aman dijalankan ulang: database, .env, dan akun yang sudah ada tidak dihapus.
set -euo pipefail
DOMAIN="${1:-}"
BRANCH="${BRANCH:-main}"
REPO="https://github.com/cupukeparat/bengkelku"
DIR=/opt/bengkelku
ENVF=/etc/bengkelku.env
PORT="${PORT:-3000}"
say(){ printf '\n== %s\n' "$*"; }
die(){ printf 'GAGAL: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "jalankan sebagai root"
command -v apt-get >/dev/null || die "skrip ini hanya untuk Ubuntu/Debian"
if [ -n "$DOMAIN" ]; then
  [[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || die "nama domain tidak valid: $DOMAIN"
fi
if [ ! -f "$ENVF" ] && ss -ltnH "sport = :$PORT" | grep -q .; then
  die "port $PORT sudah dipakai program lain. Ulangi dengan port lain, contoh: PORT=3100 bash install.sh"
fi
if [ -n "$DOMAIN" ] && ! command -v caddy >/dev/null && ss -ltnH '( sport = :80 or sport = :443 )' | grep -q .; then
  die "port 80/443 sudah dipakai web server lain. Pasang tanpa domain dulu, lalu arahkan web server itu ke 127.0.0.1:$PORT"
fi

say "Memasang paket dasar"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates openssl default-mysql-client >/dev/null
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource.sh
  bash /tmp/nodesource.sh >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi

if [ ! -f "$ENVF" ]; then
  say "Menyiapkan database"
  if ! ss -ltnH 'sport = :3306' | grep -q .; then
    apt-get install -y -qq default-mysql-server >/dev/null
  fi
  MY=(mysql --protocol=socket -uroot)
  if ! "${MY[@]}" -e 'SELECT 1' >/dev/null 2>&1; then
    read -rsp "Password root MySQL (lihat panel VPS, tidak ditampilkan): " MYSQL_PWD </dev/tty; echo
    export MYSQL_PWD
    MY=(mysql -h127.0.0.1 -uroot)
    "${MY[@]}" -e 'SELECT 1' >/dev/null || die "tidak bisa masuk ke MySQL"
  fi
  "${MY[@]}" -N -e "SELECT 1 FROM information_schema.schemata WHERE schema_name='bengkel'" | grep -q 1 \
    && die "database 'bengkel' sudah ada tetapi $ENVF tidak ada. Periksa dulu supaya data lama tidak tertimpa."
  PW="$(openssl rand -hex 24)"
  # MySQL di dalam Docker melihat koneksi dari alamat lain, jadi host akun mengikuti yang dilihat server.
  SEEN="$("${MY[@]}" -N -e "SELECT SUBSTRING_INDEX(USER(),'@',-1)")"
  case "$SEEN" in localhost|127.0.0.1) HOSTS="localhost 127.0.0.1";; *) HOSTS="%";; esac
  {
    echo "CREATE DATABASE bengkel CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
    for h in $HOSTS; do
      echo "CREATE USER 'bengkel'@'$h' IDENTIFIED BY '$PW';"
      echo "GRANT ALL PRIVILEGES ON bengkel.* TO 'bengkel'@'$h';"
    done
  } | "${MY[@]}"
  unset MYSQL_PWD
  ( umask 077; printf 'DB_HOST=127.0.0.1\nDB_USER=bengkel\nDB_NAME=bengkel\nDB_PASSWORD=%s\nPORT=%s\n' "$PW" "$PORT" > "$ENVF" )
fi
PORT="$(sed -n 's/^PORT=//p' "$ENVF")"

say "Mengambil aplikasi ($BRANCH)"
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" fetch -q origin "$BRANCH" && git -C "$DIR" checkout -q --detach FETCH_HEAD
else
  git clone -q --branch "$BRANCH" "$REPO" "$DIR"
fi
( cd "$DIR/server" && npm ci --omit=dev --silent )

id bengkel >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin bengkel
sed -i '/^HOST=/d;/^TRUST_PROXY=/d;/^COOKIE_SECURE=/d' "$ENVF"
if [ -n "$DOMAIN" ]; then printf 'HOST=127.0.0.1\nTRUST_PROXY=1\nCOOKIE_SECURE=1\n' >> "$ENVF"
else printf 'HOST=0.0.0.0\n' >> "$ENVF"; fi

say "Menjalankan layanan"
cat > /etc/systemd/system/bengkelku.service <<EOF
[Unit]
Description=Bengkel MUHIKU
After=network-online.target mysql.service mariadb.service docker.service
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
User=bengkel
WorkingDirectory=$DIR/server
EnvironmentFile=$ENVF
ExecStart=$(command -v node) server.js
Restart=always
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable -q bengkelku
systemctl restart bengkelku

say "Memasang backup harian (14 hari terakhir, /var/backups/bengkelku)"
cat > /etc/cron.daily/bengkelku-backup <<EOF
#!/bin/bash
set -euo pipefail
umask 077
. $ENVF
mkdir -p /var/backups/bengkelku
F=/var/backups/bengkelku/bengkel-\$(date +%F).sql.gz
MYSQL_PWD="\$DB_PASSWORD" mysqldump -h"\$DB_HOST" -u"\$DB_USER" --single-transaction --no-tablespaces "\$DB_NAME" | gzip > "\$F.tmp"
mv "\$F.tmp" "\$F"
find /var/backups/bengkelku -name 'bengkel-*.sql.gz' -mtime +14 -delete
EOF
chmod 755 /etc/cron.daily/bengkelku-backup

if [ -n "$DOMAIN" ]; then
  say "Menyiapkan HTTPS untuk $DOMAIN"
  if ! command -v caddy >/dev/null; then
    apt-get install -y -qq caddy >/dev/null || die "paket caddy tidak tersedia di versi OS ini"
    printf '%s {\n\tencode gzip\n\treverse_proxy 127.0.0.1:%s\n}\n' "$DOMAIN" "$PORT" > /etc/caddy/Caddyfile
  elif ! grep -qF "$DOMAIN" /etc/caddy/Caddyfile; then
    printf '\n%s {\n\tencode gzip\n\treverse_proxy 127.0.0.1:%s\n}\n' "$DOMAIN" "$PORT" >> /etc/caddy/Caddyfile
  fi
  systemctl enable -q caddy; systemctl reload-or-restart caddy
fi

ok=; for _ in $(seq 20); do curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && ok=1 && break; sleep 1; done
[ -n "$ok" ] || { journalctl -u bengkelku -n 20 --no-pager; die "aplikasi belum jalan, lihat log di atas"; }

say "Selesai"
if [ -n "$DOMAIN" ]; then echo "Buka: https://$DOMAIN"
else echo "Buka: http://$(curl -fsS -4 -m 5 https://api.ipify.org || hostname -I | awk '{print $1}'):$PORT (belum HTTPS; pakai domain sebelum dipakai sungguhan)"; fi
echo "Buat akun admin (ganti nama dan nomor):"
echo "  cd $DIR/server && set -a && . $ENVF && set +a && npm run -s admin -- \"Nama Anda\" 08xxxxxxxxxx"
