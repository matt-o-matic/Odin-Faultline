#!/usr/bin/env bash
set -euo pipefail

readonly PROFILE_ID="odin-production"
readonly APP_ROOT="/opt/faultline"
readonly RELEASE_ROOT="/opt/faultline/releases"
readonly STAGING_ROOT="/opt/faultline/staging"
readonly DATA_ROOT="/var/lib/faultline"
readonly CONFIG_ROOT="/etc/faultline"
readonly BACKUP_ROOT="/var/backups/faultline"
readonly ACME_ROOT="/var/lib/faultline-acme"
readonly PUBLIC_DOMAIN="faultline.example.com"
readonly SERVICE_USER="faultline"
readonly SERVICE_GROUP="faultline"
readonly MARKER_NAME=".faultline-owned"
readonly MARKER_VALUE="faultline-owned-v1:${PROFILE_ID}"
readonly MINIMUM_FREE_BYTES=5368709120

layout_only="false"
preflight_only="false"
prepare_private="false"
prepare_http="false"
activate_tls="false"
verify_tls="false"
selected_profile=""
certbot_email=""

fail() {
  printf 'Faultline bootstrap refused: %s\n' "$1" >&2
  exit 1
}

usage() {
  printf '%s\n' \
    "Usage: bootstrap.sh OPERATION --profile odin-production [--certbot-email ADDRESS]" \
    "Operations: --preflight-only, --layout-only, --prepare-private, --prepare-http, --activate-tls, --verify-tls"
}

while (($# > 0)); do
  case "$1" in
    --layout-only)
      [[ "${layout_only}" == "false" ]] || fail "duplicate --layout-only option"
      layout_only="true"
      shift
      ;;
    --preflight-only)
      [[ "${preflight_only}" == "false" ]] || fail "duplicate --preflight-only option"
      preflight_only="true"
      shift
      ;;
    --prepare-private)
      [[ "${prepare_private}" == "false" ]] || fail "duplicate --prepare-private option"
      prepare_private="true"
      shift
      ;;
    --prepare-http)
      [[ "${prepare_http}" == "false" ]] || fail "duplicate --prepare-http option"
      prepare_http="true"
      shift
      ;;
    --activate-tls)
      [[ "${activate_tls}" == "false" ]] || fail "duplicate --activate-tls option"
      activate_tls="true"
      shift
      ;;
    --verify-tls)
      [[ "${verify_tls}" == "false" ]] || fail "duplicate --verify-tls option"
      verify_tls="true"
      shift
      ;;
    --profile)
      [[ -z "${selected_profile}" ]] || fail "duplicate --profile option"
      (($# >= 2)) || fail "missing --profile value"
      selected_profile="$2"
      shift 2
      ;;
    --certbot-email)
      [[ -z "${certbot_email}" ]] || fail "duplicate --certbot-email option"
      (($# >= 2)) || fail "missing --certbot-email value"
      certbot_email="$2"
      shift 2
      ;;
    --help)
      usage
      exit 0
      ;;
    *)
      fail "unknown option"
      ;;
  esac
done

operation_count=0
for enabled in \
  "${layout_only}" "${preflight_only}" "${prepare_private}" \
  "${prepare_http}" "${activate_tls}" "${verify_tls}"
do
  [[ "${enabled}" == "false" ]] || ((operation_count += 1))
done
((operation_count == 1)) \
  || fail "choose exactly one bootstrap operation"
if [[ "${activate_tls}" == "true" ]]; then
  [[ -n "${certbot_email}" ]] || fail "--activate-tls requires --certbot-email"
else
  [[ -z "${certbot_email}" ]] \
    || fail "--certbot-email is valid only with --activate-tls"
fi

script_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
[[ -f "${script_root}/lib/host-preflight.sh" && ! -L "${script_root}/lib/host-preflight.sh" ]] \
  || fail "host preflight source is missing or unsafe"
# shellcheck disable=SC1091
source "${script_root}/lib/host-preflight.sh"
faultline_host_preflight \
  "${PROFILE_ID}" \
  "${selected_profile}" \
  "${PUBLIC_DOMAIN}" \
  "${MINIMUM_FREE_BYTES}"
if [[ "${preflight_only}" == "true" ]]; then
  exit 0
fi

if [[ "${verify_tls}" == "true" ]]; then
  [[ -f "${script_root}/lib/certificate-activation.sh" \
      && ! -L "${script_root}/lib/certificate-activation.sh" ]] \
    || fail "the certificate verification library is missing or unsafe"
  # shellcheck disable=SC1091
  source "${script_root}/lib/certificate-activation.sh"
  faultline_verify_certificate
  exit 0
fi

[[ -f "${script_root}/compose.production.yml" && ! -L "${script_root}/compose.production.yml" ]] \
  || fail "production Compose source is missing or unsafe"
[[ -f "${script_root}/apache/faultline-http.conf" && ! -L "${script_root}/apache/faultline-http.conf" ]] \
  || fail "HTTP virtual host source is missing or unsafe"
[[ -f "${script_root}/apache/faultline-ssl.conf" && ! -L "${script_root}/apache/faultline-ssl.conf" ]] \
  || fail "HTTPS virtual host source is missing or unsafe"

if ! getent group "${SERVICE_GROUP}" >/dev/null 2>&1; then
  groupadd --system "${SERVICE_GROUP}"
fi
if ! id "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd \
    --system \
    --gid "${SERVICE_GROUP}" \
    --home-dir /nonexistent \
    --no-create-home \
    --shell /usr/sbin/nologin \
    "${SERVICE_USER}"
fi
[[ "$(id -gn "${SERVICE_USER}")" == "${SERVICE_GROUP}" ]] \
  || fail "the existing service user has an unexpected primary group"

ensure_owned_root() {
  local path="$1"
  local owner="$2"
  local group="$3"
  local mode="$4"
  local marker="${path}/${MARKER_NAME}"

  [[ "${path}" == /* && "${path}" != "/" ]] || fail "unsafe owned root"
  [[ ! -L "${path}" ]] || fail "owned root is a symbolic link"
  if [[ -e "${path}" ]]; then
    [[ -d "${path}" ]] || fail "owned root exists but is not a directory"
    [[ -f "${marker}" && ! -L "${marker}" ]] || fail "existing directory has no Faultline ownership marker"
    [[ "$(<"${marker}")" == "${MARKER_VALUE}" ]] || fail "ownership marker does not match this profile"
  else
    install -d -o "${owner}" -g "${group}" -m "${mode}" "${path}"
    printf '%s\n' "${MARKER_VALUE}" >"${marker}"
  fi
  chown "${owner}:${group}" "${path}"
  chmod "${mode}" "${path}"
  chown root:root "${marker}"
  chmod 0644 "${marker}"
}

ensure_owned_root "${APP_ROOT}" root "${SERVICE_GROUP}" 0755
ensure_owned_root "${DATA_ROOT}" "${SERVICE_USER}" "${SERVICE_GROUP}" 0750
ensure_owned_root "${CONFIG_ROOT}" root "${SERVICE_GROUP}" 0750
ensure_owned_root "${BACKUP_ROOT}" root root 0700
ensure_owned_root "${ACME_ROOT}" root root 0755

ensure_child_directory() {
  local path="$1"
  local owner="$2"
  local group="$3"
  local mode="$4"
  [[ ! -L "${path}" ]] || fail "managed child directory is a symbolic link"
  if [[ -e "${path}" ]]; then
    [[ -d "${path}" ]] || fail "managed child path is not a directory"
  else
    install -d -o "${owner}" -g "${group}" -m "${mode}" "${path}"
  fi
  chown "${owner}:${group}" "${path}"
  chmod "${mode}" "${path}"
}

ensure_child_directory "${RELEASE_ROOT}" root "${SERVICE_GROUP}" 0750
ensure_child_directory "${STAGING_ROOT}" root "${SERVICE_GROUP}" 0750
ensure_child_directory "${APP_ROOT}/bin" root "${SERVICE_GROUP}" 0750
ensure_child_directory "${DATA_ROOT}/artifacts" "${SERVICE_USER}" "${SERVICE_GROUP}" 0750
ensure_child_directory "${DATA_ROOT}/device-releases" "${SERVICE_USER}" "${SERVICE_GROUP}" 0750
ensure_child_directory "${CONFIG_ROOT}/secrets" root "${SERVICE_GROUP}" 0750
ensure_child_directory "${CONFIG_ROOT}/apache" root "${SERVICE_GROUP}" 0750
ensure_child_directory "${ACME_ROOT}/.well-known" root root 0755
ensure_child_directory "${ACME_ROOT}/.well-known/acme-challenge" root root 0755

install_config() {
  local source="$1"
  local target="$2"
  [[ ! -L "${target}" ]] || fail "managed configuration target is a symbolic link"
  install -o root -g "${SERVICE_GROUP}" -m 0640 "${source}" "${target}"
}

install_config \
  "${script_root}/compose.production.yml" \
  "${CONFIG_ROOT}/compose.yml"
install_config \
  "${script_root}/apache/faultline-http.conf" \
  "${CONFIG_ROOT}/apache/faultline-http.conf"
install_config \
  "${script_root}/apache/faultline-ssl.conf" \
  "${CONFIG_ROOT}/apache/faultline-ssl.conf"

if [[ "${prepare_private}" == "true" ]]; then
  [[ -f "${script_root}/lib/packages.sh" && ! -L "${script_root}/lib/packages.sh" ]] \
    || fail "the package library is missing or unsafe"
  [[ -f "${script_root}/install-release.sh" && ! -L "${script_root}/install-release.sh" ]] \
    || fail "the release installer is missing or unsafe"
  [[ -f "${script_root}/publish-device-release.sh" \
      && ! -L "${script_root}/publish-device-release.sh" ]] \
    || fail "the Device release publisher is missing or unsafe"
  # shellcheck disable=SC1091
  source "${script_root}/lib/packages.sh"
  faultline_install_private_packages
  install -o root -g "${SERVICE_GROUP}" -m 0750 \
    "${script_root}/install-release.sh" \
    "${APP_ROOT}/bin/install-release.sh"
  install -o root -g "${SERVICE_GROUP}" -m 0750 \
    "${script_root}/configure-and-start.sh" \
    "${APP_ROOT}/bin/configure-and-start.sh"
  install -o root -g "${SERVICE_GROUP}" -m 0750 \
    "${script_root}/publish-device-release.sh" \
    "${APP_ROOT}/bin/publish-device-release.sh"
fi

if [[ "${prepare_http}" == "true" || "${activate_tls}" == "true" ]]; then
  for library in \
    packages.sh apache-activation.sh certificate-activation.sh
  do
    [[ -f "${script_root}/lib/${library}" && ! -L "${script_root}/lib/${library}" ]] \
      || fail "an activation library is missing or unsafe"
    # shellcheck disable=SC1090
    source "${script_root}/lib/${library}"
  done
  faultline_install_public_packages
  faultline_activate_http_site
fi
if [[ "${activate_tls}" == "true" ]]; then
  faultline_issue_and_activate_certificate "${certbot_email}"
fi

printf 'Faultline layout prepared for profile %s.\n' "${PROFILE_ID}"
