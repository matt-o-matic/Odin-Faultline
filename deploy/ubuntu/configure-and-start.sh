#!/usr/bin/env bash
set -euo pipefail

readonly PROFILE_ID="odin-production"
readonly APP_ROOT="/opt/faultline"
readonly RELEASE_ROOT="${APP_ROOT}/releases"
readonly CONFIG_ROOT="/etc/faultline"
readonly ACTIVE_MARKER="${CONFIG_ROOT}/runtime.active"

release_id=""
initial_admin_email=""
selected_profile=""

fail() {
  printf 'Faultline runtime activation refused: %s\n' "$1" >&2
  exit 1
}

while (($# > 0)); do
  case "$1" in
    --profile)
      [[ -z "${selected_profile}" && $# -ge 2 ]] \
        || fail "invalid --profile option"
      selected_profile="$2"
      shift 2
      ;;
    --release-id)
      [[ -z "${release_id}" && $# -ge 2 ]] \
        || fail "invalid --release-id option"
      release_id="$2"
      shift 2
      ;;
    --initial-admin-email)
      [[ -z "${initial_admin_email}" && $# -ge 2 ]] \
        || fail "invalid --initial-admin-email option"
      initial_admin_email="$2"
      shift 2
      ;;
    *)
      fail "unknown option"
      ;;
  esac
done

[[ "$(id -u)" == "0" ]] || fail "root privileges are required"
[[ "${selected_profile}" == "${PROFILE_ID}" ]] \
  || fail "deployment profile does not match"
[[ "${release_id}" =~ ^[a-f0-9]{40}$ ]] \
  || fail "release ID must be a lowercase full Git commit"
[[ "${initial_admin_email}" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$ ]] \
  || fail "initial administrator email is invalid"

release_path="${RELEASE_ROOT}/${release_id}"
[[ -d "${release_path}" && ! -L "${release_path}" ]] \
  || fail "release path is missing or unsafe"
[[ -f "${release_path}/.faultline-release" \
  && "$(<"${release_path}/.faultline-release")" == "${release_id}" ]] \
  || fail "release marker does not match"
[[ -f "${release_path}/deploy/ubuntu/render-runtime-config.py" \
  && ! -L "${release_path}/deploy/ubuntu/render-runtime-config.py" ]] \
  || fail "runtime renderer is missing or unsafe"
[[ -f "${release_path}/deploy/ubuntu/reconcile-keycloak.py" \
  && ! -L "${release_path}/deploy/ubuntu/reconcile-keycloak.py" ]] \
  || fail "identity reconciler is missing or unsafe"
[[ -f "${release_path}/deploy/ubuntu/compose.production.yml" \
  && ! -L "${release_path}/deploy/ubuntu/compose.production.yml" ]] \
  || fail "release Compose configuration is missing or unsafe"
[[ -f "${CONFIG_ROOT}/compose.yml" && ! -L "${CONFIG_ROOT}/compose.yml" ]] \
  || fail "production Compose configuration is missing or unsafe"

install -o root -g faultline -m 0640 \
  "${release_path}/deploy/ubuntu/compose.production.yml" \
  "${CONFIG_ROOT}/compose.yml.next"
mv -- "${CONFIG_ROOT}/compose.yml.next" "${CONFIG_ROOT}/compose.yml"

python3 "${release_path}/deploy/ubuntu/render-runtime-config.py" \
  --release-id "${release_id}" \
  --initial-admin-email "${initial_admin_email}"

compose=(
  docker compose
  --project-name faultline
  --env-file "${CONFIG_ROOT}/runtime.env"
  --file "${CONFIG_ROOT}/compose.yml"
)
"${compose[@]}" config --quiet
"${compose[@]}" up --detach postgres

for _ in {1..60}; do
  if "${compose[@]}" exec --no-TTY postgres \
    pg_isready --username=faultline --dbname=faultline \
    >/dev/null 2>&1
  then
    break
  fi
  sleep 1
done
"${compose[@]}" exec --no-TTY postgres \
  pg_isready --username=faultline --dbname=faultline \
  >/dev/null \
  || fail "PostgreSQL did not become healthy"

identity_exists="$(
  "${compose[@]}" exec --no-TTY postgres \
    psql --username=faultline --dbname=faultline \
    --tuples-only --no-align \
    --command \
    "SELECT 1 FROM pg_database WHERE datname = 'faultline_identity';"
)"
if [[ "${identity_exists}" != "1" ]]; then
  "${compose[@]}" exec --no-TTY postgres \
    createdb --username=faultline --owner=faultline faultline_identity
fi

"${compose[@]}" up --detach --build identity broker portal

wait_for_url() {
  local label="$1"
  local url="$2"
  local attempts="$3"
  local attempt
  for ((attempt = 1; attempt <= attempts; attempt += 1)); do
    if curl \
      --noproxy '*' \
      --silent \
      --show-error \
      --fail \
      --max-time 5 \
      --output /dev/null \
      "${url}" 2>/dev/null
    then
      return 0
    fi
    sleep 2
  done
  fail "${label} did not become healthy"
}

wait_for_url "identity service" \
  "http://127.0.0.1:9682/identity/realms/faultline/.well-known/openid-configuration" \
  90
python3 "${release_path}/deploy/ubuntu/reconcile-keycloak.py" \
  --administrator-email "${initial_admin_email}"
wait_for_url "broker service" "http://127.0.0.1:9681/health" 60
wait_for_url "portal service" "http://127.0.0.1:9680/health" 60

temporary_link="${APP_ROOT}/.current-${release_id}"
[[ ! -e "${temporary_link}" && ! -L "${temporary_link}" ]] \
  || fail "temporary current-release link already exists"
if [[ -e "${APP_ROOT}/current" || -L "${APP_ROOT}/current" ]]; then
  [[ -L "${APP_ROOT}/current" ]] \
    || fail "current release target is not a symbolic link"
  current_target="$(readlink "${APP_ROOT}/current")"
  [[ "${current_target}" =~ ^releases/[a-f0-9]{40}$ ]] \
    || fail "current release link has an unexpected target"
fi
ln -s "releases/${release_id}" "${temporary_link}"
mv --no-target-directory --force "${temporary_link}" "${APP_ROOT}/current"
printf 'faultline-runtime-v1:%s\n' "${release_id}" >"${ACTIVE_MARKER}"
chown root:root "${ACTIVE_MARKER}"
chmod 0644 "${ACTIVE_MARKER}"

# Release and image cleanup requires separate operator authorization.

printf 'Faultline release %s is healthy on private loopback ports.\n' \
  "${release_id}"
