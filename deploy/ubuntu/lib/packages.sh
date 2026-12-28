#!/usr/bin/env bash

faultline_install_private_packages() {
  local packages=(
    ca-certificates
    curl
  )
  if ! command -v docker >/dev/null 2>&1; then
    packages+=(docker.io)
  fi
  if ! docker_compose_available; then
    packages+=(docker-compose-v2)
  fi

  local missing=()
  local package_name
  for package_name in "${packages[@]}"; do
    package_is_installed "${package_name}" || missing+=("${package_name}")
  done
  if ((${#missing[@]} > 0)); then
    DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get update
    DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install \
      --yes \
      --no-install-recommends \
      --no-upgrade \
      "${missing[@]}"
  fi

  command -v docker >/dev/null 2>&1 \
    || fail "Docker installation did not provide the Docker CLI"
  docker_compose_available \
    || fail "Docker Compose v2 is unavailable after package installation"

  if [[ -d /run/systemd/system ]]; then
    systemctl enable --now docker
    docker info >/dev/null \
      || fail "Docker did not become healthy after package installation"
  fi
  printf 'Faultline package prerequisites are installed.\n'
}

faultline_install_public_packages() {
  faultline_install_private_packages
  install_missing_packages apache2 certbot
  command -v apache2ctl >/dev/null 2>&1 \
    || fail "Apache installation did not provide apache2ctl"
  command -v certbot >/dev/null 2>&1 \
    || fail "Certbot installation did not provide certbot"
  printf 'Faultline public-web prerequisites are installed.\n'
}

install_missing_packages() {
  local requested=("$@")
  local missing=()
  local package_name
  for package_name in "${requested[@]}"; do
    package_is_installed "${package_name}" || missing+=("${package_name}")
  done
  if ((${#missing[@]} > 0)); then
    DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get update
    DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install \
      --yes \
      --no-install-recommends \
      --no-upgrade \
      "${missing[@]}"
  fi
}

docker_compose_available() {
  command -v docker >/dev/null 2>&1 \
    && docker compose version >/dev/null 2>&1
}
