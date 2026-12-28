#!/usr/bin/env bash
set -euo pipefail

readonly PROFILE_ID="odin-production"
readonly DOMAIN="faultline.example.com"
selected_profile=""

fail() {
  printf 'Faultline inventory refused: %s\n' "$1" >&2
  exit 1
}

while (($# > 0)); do
  case "$1" in
    --profile)
      [[ -z "${selected_profile}" ]] || fail "duplicate profile"
      (($# >= 2)) || fail "missing profile value"
      selected_profile="$2"
      shift 2
      ;;
    *)
      fail "unknown option"
      ;;
  esac
done

[[ "${selected_profile}" == "${PROFILE_ID}" ]] \
  || fail "deployment profile does not match"
[[ "$(id -u)" == "0" ]] || fail "root privileges are required"

printf '%s\n' "faultline-inventory-v1:begin"
printf 'profile=%s\n' "${PROFILE_ID}"
printf 'hostname=%s\n' "$(hostname --fqdn 2>/dev/null || hostname)"
printf 'kernel=%s\n' "$(uname -sr)"
printf 'architecture=%s\n' "$(uname -m)"
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  source /etc/os-release
  printf 'os=%s\n' "${PRETTY_NAME:-unknown}"
fi
printf 'epoch=%s\n' "$(date -u +%s)"
if command -v timedatectl >/dev/null 2>&1; then
  printf 'ntp-synchronized=%s\n' "$(
    timedatectl show --property=NTPSynchronized --value 2>/dev/null \
      || printf unknown
  )"
fi

printf '%s\n' "section=dns"
getent ahosts "${DOMAIN}" 2>/dev/null \
  | awk '{ print $1 }' \
  | sort -u \
  || true

printf '%s\n' "section=disk"
df -PT --block-size=1 /opt /var /etc 2>/dev/null || true

printf '%s\n' "section=packages"
for package_name in apache2 certbot docker.io docker-ce docker-compose-v2; do
  dpkg-query \
    --show \
    --showformat="${package_name}=\${db:Status-Status} \${Version}\n" \
    "${package_name}" 2>/dev/null \
    || printf '%s=absent\n' "${package_name}"
done
if command -v docker >/dev/null 2>&1; then
  docker --version 2>/dev/null || true
  docker compose version 2>/dev/null || true
fi

printf '%s\n' "section=services"
for service_name in apache2 docker certbot.timer; do
  printf '%s.active=%s\n' "${service_name}" "$(
    systemctl is-active "${service_name}" 2>/dev/null || true
  )"
  printf '%s.enabled=%s\n' "${service_name}" "$(
    systemctl is-enabled "${service_name}" 2>/dev/null || true
  )"
done

printf '%s\n' "section=listeners"
ss --tcp --listening --numeric --process --no-header 2>/dev/null \
  | awk '$4 ~ /:(80|443|9680|9681)$/ { print }' \
  || true

printf '%s\n' "section=apache"
apache2ctl configtest 2>&1 || true
apache2ctl -S 2>&1 || true
find /etc/apache2/sites-enabled \
  -mindepth 1 \
  -maxdepth 1 \
  -type l \
  -printf '%f -> %l\n' 2>/dev/null \
  | sort \
  || true

printf '%s\n' "section=pm2-processes"
pgrep --list-full --full 'PM2|pm2' 2>/dev/null || true

printf '%s\n' "section=containers"
if command -v docker >/dev/null 2>&1; then
  docker ps \
    --format 'container={{.Names}} image={{.Image}} ports={{.Ports}}' \
    2>/dev/null \
    || true
fi

printf '%s\n' "section=faultline-paths"
for path in \
  /opt/faultline \
  /var/lib/faultline \
  /etc/faultline \
  /var/backups/faultline \
  /var/lib/faultline-acme \
  /etc/apache2/sites-available/faultline-http.conf \
  /etc/apache2/sites-available/faultline-ssl.conf \
  /etc/apache2/sites-enabled/faultline-http.conf \
  /etc/apache2/sites-enabled/faultline-ssl.conf \
  /etc/letsencrypt/live/faultline.example.com
do
  if [[ -e "${path}" || -L "${path}" ]]; then
    stat --printf='%A %U:%G %n\n' "${path}"
  else
    printf 'absent %s\n' "${path}"
  fi
done
printf '%s\n' "faultline-inventory-v1:end"
