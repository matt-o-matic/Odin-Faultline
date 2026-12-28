#!/usr/bin/env bash
# shellcheck disable=SC2154

faultline_issue_and_activate_certificate() {
  local email="$1"
  validate_certbot_email "${email}"
  preflight_http_challenge

  certbot certonly \
    --webroot \
    --webroot-path "${ACME_ROOT}" \
    --domain "${PUBLIC_DOMAIN}" \
    --cert-name "${PUBLIC_DOMAIN}" \
    --email "${email}" \
    --agree-tos \
    --non-interactive \
    --keep-until-expiring \
    --no-eff-email

  install_renewal_hook
  faultline_activate_tls_site
  if [[ -d /run/systemd/system ]] \
    && systemctl list-unit-files certbot.timer >/dev/null 2>&1
  then
    systemctl enable --now certbot.timer
  fi
  curl \
    --noproxy '*' \
    --silent \
    --show-error \
    --max-time 20 \
    --output /dev/null \
    "https://${PUBLIC_DOMAIN}/" \
    || fail "the public HTTPS origin failed certificate validation"
  printf 'Faultline TLS is active for %s.\n' "${PUBLIC_DOMAIN}"
}

faultline_verify_certificate() {
  local certificate_root="/etc/letsencrypt/live/${PUBLIC_DOMAIN}"
  local enabled_site="/etc/apache2/sites-enabled/faultline-ssl.conf"
  local expected_site="../sites-available/faultline-ssl.conf"

  command -v apache2ctl >/dev/null 2>&1 \
    || fail "Apache configuration verification is unavailable"
  command -v curl >/dev/null 2>&1 \
    || fail "public HTTPS verification is unavailable"
  command -v openssl >/dev/null 2>&1 \
    || fail "certificate verification is unavailable"
  [[ -f "${certificate_root}/fullchain.pem" ]] \
    || fail "the public certificate chain is unavailable"
  [[ -f "${certificate_root}/privkey.pem" ]] \
    || fail "the public certificate key is unavailable"
  openssl x509 \
    -checkend 86400 \
    -noout \
    -in "${certificate_root}/fullchain.pem" \
    >/dev/null \
    || fail "the public certificate is invalid or expires within 24 hours"
  [[ -L "${enabled_site}" && "$(readlink "${enabled_site}")" == "${expected_site}" ]] \
    || fail "the managed TLS site is not enabled"
  apache2ctl configtest >/dev/null \
    || fail "Apache configuration validation failed"
  if [[ -d /run/systemd/system ]]; then
    systemctl is-active --quiet certbot.timer \
      || fail "the Certbot renewal timer is not active"
    systemctl is-enabled --quiet certbot.timer \
      || fail "the Certbot renewal timer is not enabled"
  fi
  curl \
    --noproxy '*' \
    --silent \
    --show-error \
    --fail \
    --max-time 20 \
    --output /dev/null \
    "https://${PUBLIC_DOMAIN}/health" \
    || fail "the public HTTPS health endpoint failed certificate validation"
  printf 'Faultline TLS is healthy for %s.\n' "${PUBLIC_DOMAIN}"
}

validate_certbot_email() {
  local email="$1"
  [[ "${email}" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$ ]] \
    || fail "a valid Certbot account email is required"
}

preflight_http_challenge() {
  local token challenge response
  token="faultline-$(openssl rand -hex 16)"
  challenge="${ACME_ROOT}/.well-known/acme-challenge/${token}"
  printf '%s\n' "${token}" >"${challenge}"
  chmod 0644 "${challenge}"
  if ! response="$(
    curl \
      --noproxy '*' \
      --silent \
      --show-error \
      --max-time 20 \
      "http://${PUBLIC_DOMAIN}/.well-known/acme-challenge/${token}"
  )" || [[ "${response}" != "${token}" ]]
  then
    rm -f -- "${challenge}"
    fail "the public HTTP ACME challenge path is not reachable"
  fi
  rm -f -- "${challenge}"
}

install_renewal_hook() {
  local hook_dir="/etc/letsencrypt/renewal-hooks/deploy"
  local hook="${hook_dir}/faultline-apache-reload"
  install -d -o root -g root -m 0755 "${hook_dir}"
  [[ ! -L "${hook}" ]] || fail "the Certbot renewal hook target is unsafe"
  install -o root -g root -m 0755 /dev/stdin "${hook}" <<'HOOK'
#!/usr/bin/env bash
set -euo pipefail
apache2ctl configtest
systemctl reload apache2
HOOK
}
