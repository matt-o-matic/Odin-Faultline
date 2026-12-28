#!/usr/bin/env bash
set -euo pipefail

readonly PROFILE_ID="odin-production"
readonly TARGET="/tmp/faultline-bootstrap-odin-production"
readonly MARKER="${TARGET}/.faultline-bootstrap"
readonly MARKER_VALUE="faultline-bootstrap-v1:${PROFILE_ID}"

operation="${1:-}"

fail() {
  printf 'Faultline remote bootstrap refused: %s\n' "$1" >&2
  exit 1
}

validate_target() {
  [[ -d "${TARGET}" && ! -L "${TARGET}" ]] \
    || fail "the bootstrap target is missing or unsafe"
  [[ "$(realpath -e "${TARGET}")" == "${TARGET}" ]] \
    || fail "the bootstrap target is not canonical"
  [[ -f "${MARKER}" && ! -L "${MARKER}" ]] \
    || fail "the bootstrap target is unmarked"
  [[ "$(<"${MARKER}")" == "${MARKER_VALUE}" ]] \
    || fail "the bootstrap target marker does not match"
}

remove_target() {
  validate_target
  rm -rf --one-file-system -- "${TARGET}"
}

[[ "$(id -u)" == "0" ]] || fail "root privileges are required"
case "${operation}" in
  --initialize)
    if [[ -e "${TARGET}" || -L "${TARGET}" ]]; then
      remove_target
    fi
    install -d -o root -g root -m 0700 "${TARGET}"
    printf '%s\n' "${MARKER_VALUE}" >"${MARKER}"
    chmod 0600 "${MARKER}"
    printf 'faultline-bootstrap-target-v1:initialized\n'
    ;;
  --apply)
    validate_target
    trap remove_target EXIT
    if find -P "${TARGET}" -type l -print -quit | grep -q .; then
      fail "the bootstrap bundle contains a symbolic link"
    fi
    readonly bootstrap="${TARGET}/deploy/ubuntu/bootstrap.sh"
    [[ -f "${bootstrap}" && ! -L "${bootstrap}" ]] \
      || fail "the bootstrap bundle is incomplete"
    for relative_file in \
      bootstrap.sh \
      install-release.sh \
      lib/host-preflight.sh \
      lib/packages.sh
    do
      shell_file="${TARGET}/deploy/ubuntu/${relative_file}"
      [[ -f "${shell_file}" && ! -L "${shell_file}" ]] \
        || fail "the bootstrap bundle is incomplete"
      bash -n "${shell_file}" \
        || fail "bootstrap shell file deploy/ubuntu/${relative_file} has invalid syntax"
    done
    bash "${bootstrap}" --prepare-private --profile "${PROFILE_ID}"
    printf 'faultline-bootstrap-target-v1:prepared\n'
    remove_target
    trap - EXIT
    ;;
  --cleanup)
    if [[ -e "${TARGET}" || -L "${TARGET}" ]]; then
      remove_target
    fi
    printf 'faultline-bootstrap-target-v1:clean\n'
    ;;
  *)
    fail "choose one fixed bootstrap operation"
    ;;
esac
