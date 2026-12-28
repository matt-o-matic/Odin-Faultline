#!/usr/bin/env bash
set -euo pipefail

test_root=/tmp/faultline-linux-tpm
native_root=/workspace/packages/platform-crypto-native/build/Release
mkdir -p \
  "$test_root/state-a" \
  "$test_root/state-b"

if ldd "$native_root/faultline_platform_crypto.node" | grep -F "not found"; then
  echo "Packaged Linux TPM provider has unresolved runtime dependencies." >&2
  exit 1
fi
if ldd "$native_root/faultline_platform_crypto.node" \
    | grep "libtss2" \
    | grep -v "$native_root"; then
  echo "Linux TPM provider resolved a TSS dependency outside its package." >&2
  exit 1
fi

active_pid_file=
stop_tpm() {
  if [ -z "$active_pid_file" ] || [ ! -f "$active_pid_file" ]; then return; fi
  pid=$(cat "$active_pid_file")
  kill "$pid"
  attempts=0
  while kill -0 "$pid" 2>/dev/null; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 100 ]; then
      echo "Disposable TPM did not stop." >&2
      exit 1
    fi
    sleep 0.05
  done
  active_pid_file=
}
start_tpm() {
  state_root=$1
  active_pid_file="$state_root/swtpm.pid"
  swtpm socket \
    --tpm2 \
    --tpmstate "dir=$state_root" \
    --ctrl type=tcp,port=2322 \
    --server type=tcp,port=2321 \
    --flags startup-clear \
    --pid "file=$active_pid_file" \
    --daemon
}
trap stop_tpm EXIT HUP INT TERM

export TSS2_TCTI="swtpm:host=127.0.0.1,port=2321"
export LD_LIBRARY_PATH="$native_root"
start_tpm "$test_root/state-a"
npm run test:native:platform-crypto
npm run test:native:platform-crypto -- developer

source_root="$test_root/source"
clone_root="$test_root/clone"
clone_state="$test_root/clone-state.json"
npm exec -- tsx scripts/verify-linux-tpm-clone-resistance.ts \
  create "$source_root" "$clone_state"
stop_tpm
start_tpm "$test_root/state-b"
npm exec -- tsx scripts/verify-linux-tpm-clone-resistance.ts \
  copy "$source_root" "$clone_state" "$clone_root"
TSS2_LOG=all+NONE npm exec -- tsx scripts/verify-linux-tpm-clone-resistance.ts \
  sign "$clone_root" "$clone_state" reject
stop_tpm
start_tpm "$test_root/state-a"
npm exec -- tsx scripts/verify-linux-tpm-clone-resistance.ts \
  sign "$source_root" "$clone_state" accept
stop_tpm
