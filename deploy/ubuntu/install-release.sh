#!/usr/bin/env bash
set -euo pipefail

readonly PROFILE_ID="odin-production"
readonly APP_ROOT="/opt/faultline"
readonly RELEASE_ROOT="${APP_ROOT}/releases"
readonly STAGING_ROOT="${APP_ROOT}/staging"
readonly ROOT_MARKER="${APP_ROOT}/.faultline-owned"
readonly ROOT_MARKER_VALUE="faultline-owned-v1:${PROFILE_ID}"
readonly RELEASE_MARKER=".faultline-release"
readonly STAGING_MARKER=".faultline-staging"

selected_profile=""
release_id=""
staging_path=""

fail() {
  printf 'Faultline release installation refused: %s\n' "$1" >&2
  exit 1
}

while (($# > 0)); do
  case "$1" in
    --profile)
      [[ -z "${selected_profile}" ]] || fail "duplicate --profile option"
      (($# >= 2)) || fail "missing --profile value"
      selected_profile="$2"
      shift 2
      ;;
    --release-id)
      [[ -z "${release_id}" ]] || fail "duplicate --release-id option"
      (($# >= 2)) || fail "missing --release-id value"
      release_id="$2"
      shift 2
      ;;
    *)
      fail "unknown option"
      ;;
  esac
done

[[ "$(id -u)" == "0" ]] || fail "root privileges are required"
[[ "${selected_profile}" == "${PROFILE_ID}" ]] \
  || fail "deployment profile does not match this installer"
[[ "${release_id}" =~ ^[a-f0-9]{40}$ ]] \
  || fail "release ID must be a lowercase full Git commit"
[[ -d "${APP_ROOT}" && ! -L "${APP_ROOT}" ]] \
  || fail "the Faultline application root is missing or unsafe"
[[ -f "${ROOT_MARKER}" && ! -L "${ROOT_MARKER}" ]] \
  || fail "the Faultline application root is unmarked"
[[ "$(<"${ROOT_MARKER}")" == "${ROOT_MARKER_VALUE}" ]] \
  || fail "the Faultline application root belongs to another profile"
for root in "${RELEASE_ROOT}" "${STAGING_ROOT}"; do
  [[ -d "${root}" && ! -L "${root}" ]] \
    || fail "a managed release root is missing or unsafe"
  [[ "$(realpath -e "${root}")" == "${root}" ]] \
    || fail "a managed release root is not canonical"
done

readonly release_path="${RELEASE_ROOT}/${release_id}"
staging_path="${STAGING_ROOT}/${release_id}.partial"

safe_remove_staging() {
  [[ -n "${staging_path}" ]] || return 0
  [[ "${staging_path}" == "${STAGING_ROOT}/${release_id}.partial" ]] || return 0
  [[ -d "${staging_path}" && ! -L "${staging_path}" ]] || return 0
  [[ "$(realpath -e "${staging_path}")" == "${staging_path}" ]] || return 0
  local marker="${staging_path}/${STAGING_MARKER}"
  [[ -f "${marker}" && ! -L "${marker}" ]] || return 0
  [[ "$(<"${marker}")" == "${release_id}" ]] || return 0
  rm -rf --one-file-system -- "${staging_path}"
}

trap safe_remove_staging EXIT

if [[ -e "${release_path}" || -L "${release_path}" ]]; then
  [[ -d "${release_path}" && ! -L "${release_path}" ]] \
    || fail "the release target exists but is unsafe"
  marker="${release_path}/${RELEASE_MARKER}"
  [[ -f "${marker}" && ! -L "${marker}" ]] \
    || fail "the release target exists without its marker"
  [[ "$(<"${marker}")" == "${release_id}" ]] \
    || fail "the release target marker does not match"
  printf 'Faultline release %s is already installed.\n' "${release_id}"
  staging_path=""
  exit 0
fi

if [[ -e "${staging_path}" || -L "${staging_path}" ]]; then
  safe_remove_staging
  [[ ! -e "${staging_path}" && ! -L "${staging_path}" ]] \
    || fail "an unsafe or unowned partial release already exists"
fi

install -d -o root -g faultline -m 0750 "${staging_path}"
printf '%s\n' "${release_id}" >"${staging_path}/${STAGING_MARKER}"
chown root:root "${staging_path}/${STAGING_MARKER}"
chmod 0644 "${staging_path}/${STAGING_MARKER}"

tar \
  --extract \
  --file - \
  --directory "${staging_path}" \
  --no-same-owner \
  --no-same-permissions \
  --delay-directory-restore

if find -P "${staging_path}" -type l -print -quit | grep -q .; then
  fail "release archives may not contain symbolic links"
fi
for required in \
  package.json \
  package-lock.json \
  deploy/docker/Dockerfile.broker \
  deploy/docker/Dockerfile.portal \
  deploy/ubuntu/configure-and-start.sh \
  deploy/ubuntu/compose.production.yml \
  deploy/ubuntu/reconcile-keycloak.py \
  deploy/ubuntu/render-runtime-config.py
do
  [[ -f "${staging_path}/${required}" && ! -L "${staging_path}/${required}" ]] \
    || fail "the release archive is incomplete"
done

rm -- "${staging_path}/${STAGING_MARKER}"
printf '%s\n' "${release_id}" >"${staging_path}/${RELEASE_MARKER}"
chown -R root:faultline "${staging_path}"
chmod 0640 "${staging_path}/${RELEASE_MARKER}"
find "${staging_path}" -type d -exec chmod 0750 {} +
mv -- "${staging_path}" "${release_path}"
staging_path=""
trap - EXIT
printf 'Faultline release %s installed.\n' "${release_id}"
