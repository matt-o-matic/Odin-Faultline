#!/usr/bin/env bash
set -euo pipefail

readonly PROFILE_ID="odin-production"
readonly DATA_ROOT="/var/lib/faultline"
release_root=""
readonly ROOT_MARKER="${DATA_ROOT}/.faultline-owned"
readonly ROOT_MARKER_VALUE="faultline-owned-v1:${PROFILE_ID}"

selected_profile=""
platform=""
architecture=""
version=""
candidate_device=""
staging=""

fail() {
  printf 'Faultline Device release publication refused: %s\n' "$1" >&2
  exit 1
}

while (($# > 0)); do
  case "$1" in
    --profile) selected_profile="${2:-}"; shift 2 ;;
    --platform) platform="${2:-}"; shift 2 ;;
    --architecture) architecture="${2:-}"; shift 2 ;;
    --version) version="${2:-}"; shift 2 ;;
    --release-root) release_root="${2:-}"; shift 2 ;;
    --candidate-device) candidate_device="${2:-}"; shift 2 ;;
    *) fail "unknown option" ;;
  esac
done

[[ "$(id -u)" == "0" ]] || fail "root privileges are required"
[[ "${selected_profile}" == "${PROFILE_ID}" ]] || fail "profile mismatch"
[[ "${platform}" =~ ^(windows|macos|linux)$ ]] || fail "invalid platform"
[[ "${architecture}" =~ ^(x64|arm64)$ ]] || fail "invalid architecture"
[[ "${version}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$ ]] \
  || fail "invalid version"
[[ "${release_root}" == "${DATA_ROOT}/device-releases" ]] \
  || fail "release root does not match the deployment profile"
readonly RELEASE_ROOT="${release_root}"
readonly CANDIDATE_ROOT="${RELEASE_ROOT}/.candidates"
[[ -z "${candidate_device}" || ( "${candidate_device}" =~ ^dvc_[A-Za-z0-9_.-]+$ && ${#candidate_device} -le 160 ) ]] \
  || fail "invalid candidate Device"
[[ -f "${ROOT_MARKER}" && ! -L "${ROOT_MARKER}" ]] \
  || fail "Faultline data root is unmarked"
[[ "$(<"${ROOT_MARKER}")" == "${ROOT_MARKER_VALUE}" ]] \
  || fail "Faultline data root marker mismatch"
selected_root="${RELEASE_ROOT}"
if [[ -n "${candidate_device}" ]]; then
  if [[ ! -e "${CANDIDATE_ROOT}" ]]; then
    install -d -o faultline -g faultline -m 0750 "${CANDIDATE_ROOT}"
  fi
  [[ -d "${CANDIDATE_ROOT}" && ! -L "${CANDIDATE_ROOT}" ]] \
    || fail "candidate root is missing or unsafe"
  device_root="${CANDIDATE_ROOT}/${candidate_device}"
  if [[ ! -e "${device_root}" ]]; then
    install -d -o faultline -g faultline -m 0750 "${device_root}"
  fi
  selected_root="${device_root}"
fi
[[ -d "${selected_root}" && ! -L "${selected_root}" ]] \
  || fail "Device release root is missing or unsafe"
[[ "$(realpath -e "${selected_root}")" == "${selected_root}" ]] \
  || fail "Device release root is not canonical"

readonly platform_root="${selected_root}/${platform}"
readonly architecture_root="${platform_root}/${architecture}"
readonly destination="${architecture_root}/${version}"
staging="${architecture_root}/.${version}.partial.$$"

cleanup() {
  [[ -n "${staging}" && "${staging}" == "${architecture_root}/.${version}.partial.$$" ]] \
    || return 0
  [[ -d "${staging}" && ! -L "${staging}" ]] || return 0
  [[ -f "${staging}/.faultline-device-release-staging" ]] || return 0
  rm -rf --one-file-system -- "${staging}"
}
trap cleanup EXIT

for directory in "${platform_root}" "${architecture_root}"; do
  if [[ -e "${directory}" || -L "${directory}" ]]; then
    [[ -d "${directory}" && ! -L "${directory}" ]] \
      || fail "release coordinate path is unsafe"
  else
    install -d -o faultline -g faultline -m 0750 "${directory}"
  fi
done
[[ ! -e "${staging}" && ! -L "${staging}" ]] \
  || fail "release staging path already exists"
install -d -o faultline -g faultline -m 0750 "${staging}"
printf '%s\n' "${platform}/${architecture}/${version}" \
  >"${staging}/.faultline-device-release-staging"
chmod 0600 "${staging}/.faultline-device-release-staging"
cat >"${staging}/upload.tar"
chmod 0600 "${staging}/upload.tar"

python3 - \
  "${staging}/upload.tar" \
  "${staging}" \
  "${platform}" \
  "${architecture}" \
  "${version}" <<'PY'
import hashlib
import json
import pathlib
import re
import shutil
import sys
import tarfile

archive, staging, platform, architecture, version = sys.argv[1:]
staging_path = pathlib.Path(staging)
coordinate = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$")
if not coordinate.fullmatch(version):
    raise SystemExit("invalid release version")

with tarfile.open(archive, "r:") as source:
    members = source.getmembers()
    by_name = {member.name: member for member in members}
    catalog_member = by_name.get("release.json")
    if len(members) < 3 or catalog_member is None or not catalog_member.isfile():
        raise SystemExit("release archive is incomplete")
    catalog_file = source.extractfile(catalog_member)
    if catalog_file is None:
        raise SystemExit("release catalog cannot be read")
    catalog_bytes = catalog_file.read()
    if len(catalog_bytes) > 131072:
        raise SystemExit("release catalog is too large")
    catalog = json.loads(catalog_bytes)
    if (
        catalog.get("platform") != platform
        or catalog.get("architecture") != architecture
        or catalog.get("version") != version
    ):
        raise SystemExit("release catalog coordinates do not match")
    artifact = catalog.get("artifact", {})
    update = catalog.get("updateArtifact", {})
    filenames = ["release.json", artifact.get("filename"), update.get("filename")]
    if len(set(filenames)) != 3 or any(
        not isinstance(name, str)
        or not coordinate.fullmatch(name)
        for name in filenames
    ):
        raise SystemExit("release filenames are unsafe")
    expected_suffix = {"windows": ".exe", "macos": ".pkg", "linux": ".run"}[platform]
    if not filenames[1].endswith(expected_suffix) or not filenames[2].endswith(".tgz"):
        raise SystemExit("release filenames do not match the platform")
    if set(by_name) != set(filenames) or len(members) != 3:
        raise SystemExit("release archive contains unexpected members")
    for name, metadata in (
        (filenames[1], artifact),
        (filenames[2], update),
    ):
        member = by_name[name]
        if not member.isfile() or member.size != metadata.get("size"):
            raise SystemExit("release artifact size does not match")
        source_file = source.extractfile(member)
        if source_file is None:
            raise SystemExit("release artifact cannot be read")
        target = staging_path / name
        digest = hashlib.sha256()
        with target.open("xb") as output:
            while chunk := source_file.read(1024 * 1024):
                digest.update(chunk)
                output.write(chunk)
        if digest.hexdigest() != metadata.get("sha256"):
            raise SystemExit("release artifact hash does not match")
    (staging_path / "release.json").write_bytes(catalog_bytes)
PY

rm -- "${staging}/upload.tar"
chown -R faultline:faultline "${staging}"
find "${staging}" -type d -exec chmod 0750 {} +
find "${staging}" -type f -exec chmod 0640 {} +
chmod 0750 "${staging}"/*.run 2>/dev/null || true

if [[ -e "${destination}" || -L "${destination}" ]]; then
  [[ -d "${destination}" && ! -L "${destination}" ]] \
    || fail "release destination exists but is unsafe"
  if [[ "$(sha256sum "${destination}/release.json" | cut -d' ' -f1)" \
      == "$(sha256sum "${staging}/release.json" | cut -d' ' -f1)" ]]; then
    printf 'Faultline Device release %s/%s/%s is already published.\n' \
      "${platform}" "${architecture}" "${version}"
    exit 0
  fi
  fail "release destination already contains different content"
fi

rm -- "${staging}/.faultline-device-release-staging"
mv -- "${staging}" "${destination}"
staging=""
trap - EXIT
printf 'Faultline Device release %s/%s/%s published.\n' \
  "${platform}" "${architecture}" "${version}"
