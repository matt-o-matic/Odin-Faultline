#!/usr/bin/env bash
# shellcheck disable=SC2154

faultline_activate_http_site() {
  activate_apache_site \
    "faultline-http" \
    "${CONFIG_ROOT}/apache/faultline-http.conf"
}

faultline_activate_tls_site() {
  [[ -f "/etc/letsencrypt/live/${PUBLIC_DOMAIN}/fullchain.pem" ]] \
    || fail "the public certificate chain is unavailable"
  [[ -f "/etc/letsencrypt/live/${PUBLIC_DOMAIN}/privkey.pem" ]] \
    || fail "the public certificate key is unavailable"
  openssl x509 \
    -checkend 86400 \
    -noout \
    -in "/etc/letsencrypt/live/${PUBLIC_DOMAIN}/fullchain.pem" \
    >/dev/null \
    || fail "the public certificate is invalid or expires within 24 hours"
  activate_apache_site \
    "faultline-ssl" \
    "${CONFIG_ROOT}/apache/faultline-ssl.conf"
}

activate_apache_site() {
  local site_name="$1"
  local source="$2"
  local available="/etc/apache2/sites-available/${site_name}.conf"
  local enabled="/etc/apache2/sites-enabled/${site_name}.conf"
  local expected_link="../sites-available/${site_name}.conf"
  local backup
  local was_enabled="false"
  local was_active="false"

  [[ "${site_name}" == "faultline-http" || "${site_name}" == "faultline-ssl" ]] \
    || fail "an unapproved Apache site was requested"
  [[ -f "${source}" && ! -L "${source}" ]] \
    || fail "the managed Apache source is missing or unsafe"
  [[ ! -L "${available}" ]] \
    || fail "the managed Apache available-site target is a symbolic link"
  if [[ -e "${enabled}" ]]; then
    [[ -L "${enabled}" && "$(readlink "${enabled}")" == "${expected_link}" ]] \
      || fail "the managed Apache enabled-site target is unexpected"
    was_enabled="true"
  fi
  apache_is_active && was_active="true"

  backup="$(mktemp -d "${BACKUP_ROOT}/apache-${site_name}.XXXXXXXX")"
  chmod 0700 "${backup}"
  if [[ -f "${available}" ]]; then
    cp --preserve=mode,timestamps "${available}" "${backup}/previous.conf"
  fi
  printf '%s\n' "${was_enabled}" >"${backup}/was-enabled"
  printf '%s\n' "${was_active}" >"${backup}/was-active"

  a2enmod deflate filter headers proxy proxy_http proxy_wstunnel rewrite ssl >/dev/null
  install -o root -g root -m 0644 "${source}" "${available}"
  if [[ "${was_enabled}" == "false" ]]; then
    ln -s "${expected_link}" "${enabled}"
  fi

  if ! apache2ctl configtest; then
    restore_apache_site \
      "${available}" "${enabled}" "${expected_link}" "${backup}"
    fail "Apache configuration validation failed; the prior Faultline site was restored"
  fi
  if ! reload_or_start_apache; then
    restore_apache_site \
      "${available}" "${enabled}" "${expected_link}" "${backup}"
    restore_apache_running_state "${was_active}"
    fail "Apache activation failed; the prior Faultline site was restored"
  fi
  printf 'Faultline Apache site %s is active; prior state is in %s.\n' \
    "${site_name}" "${backup}"
}

restore_apache_site() {
  local available="$1"
  local enabled="$2"
  local expected_link="$3"
  local backup="$4"
  local was_enabled
  was_enabled="$(<"${backup}/was-enabled")"

  if [[ -L "${enabled}" && "$(readlink "${enabled}")" == "${expected_link}" ]]; then
    rm -- "${enabled}"
  fi
  rm -f -- "${available}"
  if [[ -f "${backup}/previous.conf" ]]; then
    install -o root -g root -m 0644 "${backup}/previous.conf" "${available}"
  fi
  if [[ "${was_enabled}" == "true" ]]; then
    ln -s "${expected_link}" "${enabled}"
  fi
}

restore_apache_running_state() {
  local was_active="$1"
  if [[ "${was_active}" == "true" ]]; then
    reload_or_start_apache || true
  else
    stop_apache || true
  fi
}

reload_or_start_apache() {
  if [[ -d /run/systemd/system ]]; then
    systemctl enable apache2 >/dev/null
    if systemctl is-active --quiet apache2; then
      systemctl reload apache2
    else
      systemctl start apache2
    fi
  elif apache_is_active; then
    apache2ctl graceful
  else
    apache2ctl start
  fi
}

stop_apache() {
  if [[ -d /run/systemd/system ]]; then
    systemctl stop apache2
  elif apache_is_active; then
    apache2ctl stop
  fi
}

apache_is_active() {
  if [[ -d /run/systemd/system ]]; then
    systemctl is-active --quiet apache2
  elif [[ -r /run/apache2/apache2.pid ]]; then
    kill -0 "$(<"/run/apache2/apache2.pid")" 2>/dev/null
  else
    return 1
  fi
}
