#!/usr/bin/env bash

faultline_host_preflight() {
  local expected_profile="$1"
  local selected_profile="$2"
  local public_domain="$3"
  local minimum_free_bytes="$4"

  [[ "$(id -u)" == "0" ]] || fail "root privileges are required"
  [[ "${selected_profile}" == "${expected_profile}" ]] \
    || fail "deployment profile does not match this release"
  [[ "$(uname -s)" == "Linux" ]] || fail "Linux is required"
  [[ -r /etc/os-release ]] || fail "cannot identify the operating system"

  # shellcheck disable=SC1091
  source /etc/os-release
  [[ "${ID:-}" == "ubuntu" ]] || fail "Ubuntu is required"
  case "${VERSION_ID:-}" in
    22.04|24.04|26.04) ;;
    *) fail "unsupported Ubuntu release" ;;
  esac
  case "$(uname -m)" in
    x86_64|aarch64) ;;
    *) fail "unsupported architecture" ;;
  esac

  require_commands
  validate_clock
  validate_proxy_absence
  validate_public_dns "${public_domain}"
  validate_disk "${minimum_free_bytes}"
  validate_package_state
  validate_listeners

  printf 'Faultline host preflight passed for profile %s on %s (%s).\n' \
    "${expected_profile}" "${VERSION_ID}" "$(uname -m)"
}

require_commands() {
  local command_name
  for command_name in \
    apt-cache awk date df dpkg dpkg-query getent grep hostname pgrep sed sort ss
  do
    command -v "${command_name}" >/dev/null 2>&1 \
      || fail "required host command is unavailable"
  done
}

validate_clock() {
  local now
  now="$(date -u +%s)"
  [[ "${now}" =~ ^[0-9]+$ ]] || fail "cannot read the system clock"
  ((now >= 1767225600)) || fail "system clock is implausibly old"

  if [[ -d /run/systemd/system ]]; then
    command -v timedatectl >/dev/null 2>&1 \
      || fail "systemd time status is unavailable"
    [[ "$(timedatectl show --property=NTPSynchronized --value 2>/dev/null)" == "yes" ]] \
      || fail "system clock is not synchronized"
  fi
}

validate_proxy_absence() {
  local variable
  for variable in \
    HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
  do
    [[ -z "${!variable:-}" ]] \
      || fail "proxy-configured deployment hosts are not supported"
  done
}

validate_public_dns() {
  local domain="$1"
  local addresses
  addresses="$(
    getent ahostsv4 "${domain}" 2>/dev/null \
      | awk '{ print $1 }' \
      | sort -u
  )"
  [[ -n "${addresses}" ]] || fail "public domain does not resolve over IPv4"

  local address
  while IFS= read -r address; do
    if is_public_ipv4 "${address}"; then
      return
    fi
  done <<<"${addresses}"
  fail "public domain resolves only to non-public IPv4 addresses"
}

is_public_ipv4() {
  local address="$1"
  local first second
  IFS=. read -r first second _ <<<"${address}"
  [[ "${first}" =~ ^[0-9]+$ && "${second}" =~ ^[0-9]+$ ]] || return 1
  ((first >= 1 && first <= 223)) || return 1
  ((first != 10 && first != 127)) || return 1
  ! ((first == 169 && second == 254)) || return 1
  ! ((first == 172 && second >= 16 && second <= 31)) || return 1
  ! ((first == 192 && second == 168)) || return 1
  ! ((first == 100 && second >= 64 && second <= 127)) || return 1
  ! ((first == 192 && second == 0)) || return 1
  ! ((first == 198 && (second == 18 || second == 19 || second == 51))) || return 1
  ! ((first == 203 && second == 0)) || return 1
}

validate_disk() {
  local minimum_free_bytes="$1"
  local path available
  for path in /opt /var /etc; do
    available="$(
      df --output=avail --block-size=1 "${path}" \
        | awk 'NR == 2 { print $1 }'
    )"
    [[ "${available}" =~ ^[0-9]+$ ]] || fail "cannot determine available disk space"
    ((available >= minimum_free_bytes)) \
      || fail "insufficient free disk space for Faultline"
  done
}

validate_package_state() {
  if pgrep -x apt >/dev/null \
    || pgrep -x apt-get >/dev/null \
    || pgrep -x dpkg >/dev/null \
    || pgrep --full -- \
      '(^|[[:space:]])/usr/bin/unattended-upgrade([[:space:]]|$)' \
      >/dev/null
  then
    fail "the Ubuntu package manager is busy"
  fi
  [[ -z "$(dpkg --audit)" ]] || fail "dpkg reports an incomplete package state"
  # Pending kernel activation is operator maintenance, not a deploy prerequisite.

  local package_name
  for package_name in \
    apache2 ca-certificates certbot curl docker-compose-v2 docker.io
  do
    package_is_installed "${package_name}" \
      || package_has_candidate "${package_name}" \
      || fail "a required Ubuntu package is unavailable"
  done
}

package_is_installed() {
  local package_name="$1"
  [[ "$(
    dpkg-query --show --showformat='${db:Status-Status}' \
      "${package_name}" 2>/dev/null || true
  )" == "installed" ]]
}

package_has_candidate() {
  local package_name="$1"
  apt-cache policy "${package_name}" \
    | sed -n 's/^[[:space:]]*Candidate:[[:space:]]*//p' \
    | grep -Eqv '^(|\(none\))$'
}

validate_listeners() {
  local port listeners
  local managed_runtime="false"
  if [[ -f /etc/faultline/runtime.active \
    && ! -L /etc/faultline/runtime.active ]] \
    && grep -Eq '^faultline-runtime-v1:[a-f0-9]{40}$' \
      /etc/faultline/runtime.active
  then
    managed_runtime="true"
  fi
  for port in 9680 9681 9682; do
    listeners="$(listeners_for_port "${port}")"
    [[ -z "${listeners}" || "${managed_runtime}" == "true" ]] \
      || fail "Faultline application port ${port} is already in use"
  done
  for port in 80 443; do
    listeners="$(listeners_for_port "${port}")"
    if [[ -n "${listeners}" ]] \
      && grep -Eqv 'users:\(\("(apache2|httpd)"' <<<"${listeners}"
    then
      fail "a public web port is owned by a non-Apache process"
    fi
  done
}

listeners_for_port() {
  local port="$1"
  ss --tcp --listening --numeric --process --no-header \
    "sport = :${port}" 2>/dev/null
}
